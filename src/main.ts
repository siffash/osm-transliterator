import os from "node:os";
import { parseArgs } from "node:util";
import { transliterate as libraryTransliterate } from "transliterate-any-to-any";
import {
  createNominatimAdapter,
  type NominatimAdapter,
  NominatimUnavailableError,
} from "./adapter/nominatim";
import { readInstalledPackages } from "./adapter/installed-packages";
import {
  type CheckpointFlags,
  createPostgresAdapter,
  type FeaturePosition,
  type PostgresAdapter,
  type RunLock,
} from "./adapter/postgres";
import {
  createTransliterationPool,
  type TransliterationPool,
} from "./adapter/transliteration-pool";
import { isSupportedLanguage, SUPPORTED_LANGUAGES } from "./core/language-resolver";
import {
  createTransliterationEngine,
  type Transliterate,
  type Warn,
} from "./core/transliteration-engine";
import { type Feature, type FeatureLocation, planFeature, type PipelineResult } from "./index";

export type CliOptions = {
  dbUrl: string;
  nominatimUrl: string;
  includePoi: boolean;
  targetLangs?: string[];
  prefixed: boolean;
  batchSize: number;
  concurrency: number;
};

export type ParsedArgs = { help: true } | { help: false; options: CliOptions };

export const STOP_SIGNALS = ["SIGINT", "SIGTERM"] as const;

export type StopSignal = (typeof STOP_SIGNALS)[number];

export type MainIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
  onStopSignal?: (listener: (signal: StopSignal) => void) => () => void;
};

export const DEFAULT_BATCH_SIZE = 500;

export const EXIT_CODES = { ok: 0, failed: 1, usage: 2, unavailable: 3 } as const;

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const USAGE = `Usage: osm-transliterator --db-url <connection-string> --nominatim-url <url> [options]

Fills in missing name:<lang> tags of OpenStreetMap features in a PostgreSQL database.

Flags:
  --db-url <connection-string>   PostgreSQL connection string (required)
  --nominatim-url <url>          Base URL of the self-hosted Nominatim instance (required)
  --include-poi                  Also process POI classes (default: off)
  --target-langs <list>          Comma-separated subset of the 52 languages, e.g. fr,de,sr
                                 (default: all 52)
  --prefixed                     Write name:<lang>:x-translit instead of name:<lang>
                                 (default: off)
  --batch-size <n>               Entries per bucket, and in the direct-write queue, before
                                 flushing; also the number of features between checkpoints
                                 (default: ${DEFAULT_BATCH_SIZE})
  --concurrency <n>              Worker threads for transliteration only; 1 = no worker
                                 threads (default: os.availableParallelism())
  --help                         Print this usage and exit

A progress line goes to stderr every 30 seconds. Ctrl+C (or SIGTERM) stops after the
current feature, saves the position and prints the summary; a second Ctrl+C stops
at once.

Exit codes:
  0    finished, or --help
  1    stopped by an error that needs a fix before rerunning
  2    invalid flags, or flags that differ from the saved checkpoint
  3    Nominatim or the database could not be reached, or another session kept
       features locked; rerun later to resume
  130  stopped by Ctrl+C (SIGINT) after saving the position; rerun to resume
  143  the same, for SIGTERM
`;

const ALL_LANGUAGES_KEY = [...SUPPORTED_LANGUAGES].sort().join(",");

export const normalizeTargetLangs = (value: string): string[] | undefined => {
  const items = value.split(",").map(item => item.trim());
  if (items.every(item => item === "")) {
    throw new Error("--target-langs is empty: give at least one language code, e.g. fr,de");
  }
  if (items.includes("")) {
    throw new Error(
      `--target-langs ${JSON.stringify(value)} has an empty item: ` +
        "separate the codes with single commas, e.g. fr,de",
    );
  }
  const unsupported = [...new Set(items.filter(item => !isSupportedLanguage(item.toLowerCase())))];
  if (unsupported.length > 0) {
    throw new Error(
      `--target-langs contains unsupported language code(s): ${unsupported.join(", ")}. ` +
        `Supported codes: ${ALL_LANGUAGES_KEY}`,
    );
  }
  const normalized = [...new Set(items.map(item => item.toLowerCase()))].sort();
  return normalized.join(",") === ALL_LANGUAGES_KEY ? undefined : normalized;
};

const parsePositiveInteger = (flag: string, value: string | undefined, fallback: number) => {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    throw new Error(`--${flag} must be a whole number of at least 1, got "${value}"`);
  }
  return number;
};

const requireValue = (flag: string, value: string | undefined): string => {
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing required flag --${flag}`);
  }
  return value;
};

const checkNominatimUrl = (value: string): string => {
  const trimmed = value.trim();
  let url: URL | undefined;
  try {
    url = new URL(trimmed);
  } catch {
    url = undefined;
  }
  if (url?.protocol !== "http:" && url?.protocol !== "https:") {
    throw new Error(
      `--nominatim-url must be an http:// or https:// URL, e.g. http://localhost:8080, got "${value}"`,
    );
  }
  return trimmed;
};

const endOfFlags = (args: readonly string[]) => {
  const index = args.indexOf("--");
  return index === -1 ? args : args.slice(0, index);
};

export const parseFlags = (args: readonly string[]): ParsedArgs => {
  if (endOfFlags(args).includes("--help")) return { help: true };
  const { values, tokens } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    tokens: true,
    options: {
      "db-url": { type: "string" },
      "nominatim-url": { type: "string" },
      "include-poi": { type: "boolean", default: false },
      "target-langs": { type: "string" },
      prefixed: { type: "boolean", default: false },
      "batch-size": { type: "string" },
      concurrency: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error(`--${token.name} is given more than once`);
    seen.add(token.name);
  }
  const targetLangsFlag = values["target-langs"];
  const options: CliOptions = {
    dbUrl: requireValue("db-url", values["db-url"]),
    nominatimUrl: requireValue("nominatim-url", values["nominatim-url"]),
    includePoi: values["include-poi"],
    prefixed: values.prefixed,
    batchSize: parsePositiveInteger("batch-size", values["batch-size"], DEFAULT_BATCH_SIZE),
    concurrency: parsePositiveInteger("concurrency", values.concurrency, os.availableParallelism()),
  };
  if (targetLangsFlag !== undefined) {
    const targetLangs = normalizeTargetLangs(targetLangsFlag);
    if (targetLangs) options.targetLangs = targetLangs;
  }
  options.nominatimUrl = checkNominatimUrl(options.nominatimUrl);
  return { help: false, options };
};

export type RunOptions = Pick<
  CliOptions,
  "includePoi" | "targetLangs" | "prefixed" | "batchSize" | "concurrency"
>;

export type RunDeps = {
  nominatim: Pick<
    NominatimAdapter,
    "locate" | "ignoredEntryCounts" | "readDataDate" | "findDefaultLanguages"
  >;
  postgres: Pick<
    PostgresAdapter,
    | "readFeatures"
    | "countFeatures"
    | "write"
    | "createCheckpointTable"
    | "readCheckpoint"
    | "saveCheckpoint"
    | "deleteCheckpoint"
    | "readImportInfo"
    | "findDefaultLanguageBoundary"
    | "lockRun"
  >;
  installedPackages: readonly string[];
  getTransliterate: (concurrency: number) => Transliterate;
  warn: Warn;
  stopSignal?: AbortSignal;
  progress?: (line: string) => void;
  now?: () => number;
};

export type RunInputs = { dataDate: string; featuresTable: number; packages: string[] };

export type RunSkips = {
  wholeFeature: number;
  validation: number;
  emptyResult: number;
  transliterationError: number;
};

export type RunCounts = {
  processed: number;
  totals: Record<string, number>;
  skips: RunSkips;
  transliterationErrorsByPair: Record<string, number>;
  ignoredEntries: Record<string, number>;
};

export type RunSummary = RunCounts & { resumed: boolean; stopped: boolean };

export type ProgressState = {
  done: number;
  total?: number;
  counting: boolean;
  processedThisRun: number;
  elapsedMs: number;
};

export const PROGRESS_INTERVAL_MS = 30_000;

const CHECKPOINT_TABLE = "osm_transliterator_checkpoint";

export const libraryTransliterateFunction: Transliterate = (texts, options) =>
  libraryTransliterate(texts, options);

const errorMessage = (error: unknown): string => {
  if (error instanceof AggregateError && error.message.trim() === "" && error.errors.length > 0) {
    return error.errors.map(errorMessage).join("; ");
  }
  if (error instanceof Error) {
    if (error.message.trim() !== "") return error.message;
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" && code !== "" ? code : error.name;
  }
  return String(error);
};

const checkpointFlagsOf = ({ includePoi, prefixed, targetLangs }: RunOptions): CheckpointFlags => ({
  includePoi,
  prefixed,
  targetLangs: targetLangs ?? null,
});

const sameTargetLangs = (saved: unknown, current: readonly string[] | null): boolean =>
  current === null
    ? saved === null || saved === undefined
    : Array.isArray(saved) &&
      saved.length === current.length &&
      saved.every((code, index) => code === current[index]);

const sameFlags = (saved: CheckpointFlags, current: CheckpointFlags): boolean =>
  saved.includePoi === current.includePoi &&
  saved.prefixed === current.prefixed &&
  sameTargetLangs(saved.targetLangs, current.targetLangs);

const describeTargetLangs = (targetLangs: unknown): string => {
  if (targetLangs === null || targetLangs === undefined) return "no --target-langs (all 52)";
  return Array.isArray(targetLangs)
    ? `--target-langs ${targetLangs.join(",")}`
    : `--target-langs ${JSON.stringify(targetLangs)}`;
};

const describeFlags = ({ includePoi, prefixed, targetLangs }: CheckpointFlags): string =>
  [
    includePoi === true ? "--include-poi" : "no --include-poi",
    describeTargetLangs(targetLangs),
    prefixed === true ? "--prefixed" : "no --prefixed",
  ].join(", ");

const flagMismatchError = (
  position: FeaturePosition,
  saved: CheckpointFlags,
  current: CheckpointFlags,
): Error =>
  new UsageError(
    `The saved checkpoint in ${CHECKPOINT_TABLE} (at ${position.osmType}${position.osmId}) was made with different flags.\n` +
      `  Saved:    ${describeFlags(saved)}\n` +
      `  This run: ${describeFlags(current)}\n` +
      `Either rerun with the original flags to resume, or delete the checkpoint row ` +
      `(DELETE FROM ${CHECKPOINT_TABLE};) to start from the beginning.`,
  );

const SETUP_STEP_2 = "README, Setup step 2";

const normalizeDate = (text: string): string | undefined => {
  const trimmed = text.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    return undefined;
  }
  const time = Date.parse(trimmed);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString().replace(".000Z", "Z");
};

const readDataInputs = async ({
  nominatim,
  postgres,
}: RunDeps): Promise<Omit<RunInputs, "packages">> => {
  const info = await postgres.readImportInfo();
  if (info.featuresTable === undefined) {
    throw new Error(`This database has no features table: import it first (${SETUP_STEP_2}).`);
  }
  if (!info.hasOsm2pgsqlProperties) {
    throw new Error(
      "This database has no osm2pgsql_properties table, so the date of the data in features " +
        `cannot be compared with Nominatim's: import features with osm2pgsql 1.9 or later (${SETUP_STEP_2}).`,
    );
  }
  const featuresDate = info.dataDate === undefined ? undefined : normalizeDate(info.dataDate);
  if (featuresDate === undefined) {
    throw new Error(
      `osm2pgsql_properties has no usable current_timestamp (${info.dataDate === undefined ? "no such row" : JSON.stringify(info.dataDate)}): ` +
        `re-import features with osm2pgsql 1.9 or later (${SETUP_STEP_2}).`,
    );
  }
  const nominatimText = await nominatim.readDataDate();
  const nominatimDate = normalizeDate(nominatimText);
  if (nominatimDate === undefined) {
    throw new Error(
      `Nominatim's /status gives a data_updated that is not a time with a time zone: ${JSON.stringify(nominatimText)}`,
    );
  }
  if (nominatimDate !== featuresDate) {
    throw new Error(
      "features and Nominatim hold data of different dates: they were not imported from the same " +
        ".pbf file, or Nominatim was updated after its import.\n" +
        `  features (osm2pgsql_properties current_timestamp): ${featuresDate}\n` +
        `  Nominatim (/status data_updated):                  ${nominatimDate}\n` +
        "Import both from the same file, and keep Nominatim frozen (no replication updates) " +
        "until the run has finished.",
    );
  }
  return { dataDate: featuresDate, featuresTable: info.featuresTable };
};

const checkNominatimStyle = async ({ nominatim, postgres, warn }: RunDeps): Promise<void> => {
  const boundary = await postgres.findDefaultLanguageBoundary();
  if (boundary === undefined) return;
  const found = await nominatim.findDefaultLanguages([boundary.id]);
  const described = `${boundary.id}, which has default_language=${boundary.defaultLanguage} in features`;
  if (!found.has(boundary.id)) {
    warn(`Could not check Nominatim's import style: its /lookup does not know ${described}.`);
    return;
  }
  const value = found.get(boundary.id);
  if (typeof value === "string" && value.trim() !== "") return;
  throw new Error(
    `Nominatim was not imported with the extratags style: its /lookup gives no default_language for ${described}. ` +
      "Without it no region language is ever found. Re-import Nominatim with the extratags style " +
      "(README, Setup step 3).",
  );
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const describeSaved = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "nothing");

const dataChanges = (
  saved: Record<string, unknown>,
  current: RunInputs | Omit<RunInputs, "packages">,
): string[] => {
  const changes: string[] = [];
  if (saved.featuresTable !== current.featuresTable) {
    changes.push(
      "features is not the same table any more: it was re-imported, or restored from a backup",
    );
  }
  if (saved.dataDate !== current.dataDate) {
    changes.push(
      `data date of features and Nominatim: was ${describeSaved(saved.dataDate)}, now ${current.dataDate}`,
    );
  }
  return changes;
};

const versionsByName = (packages: readonly string[]): Map<string, string[]> => {
  const byName = new Map<string, string[]>();
  for (const item of packages) {
    const at = item.lastIndexOf("@");
    const name = at > 0 ? item.slice(0, at) : item;
    const version = at > 0 ? item.slice(at + 1) : "";
    byName.set(name, [...(byName.get(name) ?? []), version].sort());
  }
  return byName;
};

const describeVersions = (versions: string[] | undefined): string =>
  versions === undefined ? "not installed" : versions.join(" and ");

const packageChanges = (saved: readonly string[], current: readonly string[]): string[] => {
  const before = versionsByName(saved);
  const after = versionsByName(current);
  return [...new Set([...before.keys(), ...after.keys()])]
    .sort()
    .filter(name => describeVersions(before.get(name)) !== describeVersions(after.get(name)))
    .map(
      name =>
        `package ${name}: was ${describeVersions(before.get(name))}, now ${describeVersions(after.get(name))}`,
    );
};

const SKIP_KEYS = ["wholeFeature", "validation", "emptyResult", "transliterationError"] as const;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isCountRecord = (value: unknown): value is Record<string, number> =>
  isRecord(value) && Object.values(value).every(isCount);

const readSavedCounts = (value: unknown): RunCounts | undefined => {
  if (!isRecord(value)) return undefined;
  const { processed, totals, skips, transliterationErrorsByPair, ignoredEntries } = value;
  if (
    !isCount(processed) ||
    !isCountRecord(totals) ||
    !isCountRecord(transliterationErrorsByPair) ||
    !isCountRecord(ignoredEntries) ||
    !isRecord(skips) ||
    !SKIP_KEYS.every(key => isCount(skips[key]))
  ) {
    return undefined;
  }
  return {
    processed,
    totals,
    skips: {
      wholeFeature: skips.wholeFeature as number,
      validation: skips.validation as number,
      emptyResult: skips.emptyResult as number,
      transliterationError: skips.transliterationError as number,
    },
    transliterationErrorsByPair,
    ignoredEntries,
  };
};

const NO_COUNTS: RunCounts = {
  processed: 0,
  totals: {},
  skips: { wholeFeature: 0, validation: 0, emptyResult: 0, transliterationError: 0 },
  transliterationErrorsByPair: {},
  ignoredEntries: {},
};

const addRecords = (
  a: Record<string, number>,
  b: Record<string, number>,
): Record<string, number> => {
  const sums = new Map(Object.entries(a));
  for (const [key, count] of Object.entries(b)) sums.set(key, (sums.get(key) ?? 0) + count);
  return Object.fromEntries(sums);
};

const addCounts = (a: RunCounts, b: RunCounts): RunCounts => ({
  processed: a.processed + b.processed,
  totals: addRecords(a.totals, b.totals),
  skips: {
    wholeFeature: a.skips.wholeFeature + b.skips.wholeFeature,
    validation: a.skips.validation + b.skips.validation,
    emptyResult: a.skips.emptyResult + b.skips.emptyResult,
    transliterationError: a.skips.transliterationError + b.skips.transliterationError,
  },
  transliterationErrorsByPair: addRecords(
    a.transliterationErrorsByPair,
    b.transliterationErrorsByPair,
  ),
  ignoredEntries: addRecords(a.ignoredEntries, b.ignoredEntries),
});

const EARLIER_VERSION_CHANGE =
  "the checkpoint was saved by an earlier osm-transliterator, which did not record its inputs and counts";

const inputChanges = (saved: unknown, current: RunInputs): string[] => {
  if (!isRecord(saved)) return [EARLIER_VERSION_CHANGE];
  const savedPackages = Array.isArray(saved.packages) ? saved.packages.map(String) : [];
  return [...dataChanges(saved, current), ...packageChanges(savedPackages, current.packages)];
};

const RESTART_ADVICE =
  "Names already written are never replaced, so going on would mix names made from different inputs. " +
  "Either put the saved inputs back and rerun the same command to resume, or start over: " +
  `delete the checkpoint row (DELETE FROM ${CHECKPOINT_TABLE};) and run again on a fresh import of features.`;

const inputsChangedError = (context: string, changes: string[]): Error =>
  new Error(`${context}:\n${changes.map(change => `  ${change}\n`).join("")}${RESTART_ADVICE}`);

const confirmDataUnchanged = async (deps: RunDeps, inputs: RunInputs): Promise<void> => {
  const changes = dataChanges(inputs, await readDataInputs(deps));
  if (changes.length > 0) {
    throw inputsChangedError(
      "The inputs changed during the run (the checkpoint stays at its last saved position)",
      changes,
    );
  }
};

const lockedError = (holderPid: number | undefined): Error =>
  new Error(
    "Another osm-transliterator run is already working on this database" +
      (holderPid === undefined ? "" : ` (PostgreSQL backend pid ${holderPid})`) +
      ". Only one run may work on a database at a time: wait for it to finish, or stop it, then rerun.",
  );

const featureError = ({ osmType, osmId }: Feature, error: unknown): Error =>
  new Error(`${osmType}${osmId}: ${errorMessage(error)}`, { cause: error });

const NO_LOCATION: FeatureLocation = { chain: [] };

const formatCount = (count: number): string => count.toLocaleString("en-US");

const describeRate = (perSecond: number): string => {
  if (perSecond >= 9.95) return `${Math.round(perSecond)} features/second`;
  if (perSecond >= 0.1) return `${perSecond.toFixed(1)} features/second`;
  return "under 0.1 features/second";
};

const describeTimeLeft = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "less than a minute left";
  if (minutes < 60) return `about ${minutes} min left`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `about ${hours} h left` : `about ${hours} h ${rest} min left`;
};

export const formatProgress = ({
  done,
  total,
  counting,
  processedThisRun,
  elapsedMs,
}: ProgressState): string => {
  const parts: string[] = [];
  if (total === undefined) {
    parts.push(
      `${formatCount(done)} features done${counting ? " (still counting the features in scope)" : ""}`,
    );
  } else {
    const whole = Math.max(total, done);
    const percent = whole === 0 ? 100 : Math.floor((done * 1000) / whole) / 10;
    parts.push(`${formatCount(done)} of ${formatCount(whole)} features (${percent.toFixed(1)}%)`);
  }
  const perSecond = elapsedMs > 0 ? (processedThisRun * 1000) / elapsedMs : 0;
  if (perSecond > 0) {
    parts.push(describeRate(perSecond));
    if (total !== undefined) {
      parts.push(describeTimeLeft((Math.max(total - done, 0) / perSecond) * 1000));
    }
  }
  return `Progress: ${parts.join(", ")}`;
};

export const run = async (options: RunOptions, deps: RunDeps): Promise<RunSummary> => {
  const { postgres } = deps;
  const lock = await postgres.lockRun();
  if (!lock.acquired) throw lockedError(lock.holderPid);
  try {
    return await runLocked(options, deps, lock);
  } finally {
    await lock.release().catch(() => undefined);
  }
};

const runLocked = async (
  options: RunOptions,
  deps: RunDeps,
  lock: Pick<Extract<RunLock, { acquired: true }>, "holdFeatures" | "confirm">,
): Promise<RunSummary> => {
  const { nominatim, postgres, stopSignal } = deps;
  const progress = deps.progress ?? (() => undefined);
  const now = deps.now ?? Date.now;
  const flags = checkpointFlagsOf(options);
  const inputs: RunInputs = {
    ...(await readDataInputs(deps)),
    packages: [...deps.installedPackages],
  };
  await lock.holdFeatures();
  await checkNominatimStyle(deps);
  await postgres.createCheckpointTable();
  const checkpoint = await postgres.readCheckpoint();
  if (checkpoint && !sameFlags(checkpoint.flags, flags)) {
    throw flagMismatchError(checkpoint.position, checkpoint.flags, flags);
  }
  let saved = NO_COUNTS;
  if (checkpoint) {
    const savedCounts = readSavedCounts(checkpoint.counts);
    const changes =
      savedCounts === undefined
        ? [EARLIER_VERSION_CHANGE]
        : inputChanges(checkpoint.inputs, inputs);
    if (savedCounts === undefined || changes.length > 0) {
      const { osmType, osmId } = checkpoint.position;
      throw inputsChangedError(
        `The saved checkpoint in ${CHECKPOINT_TABLE} (at ${osmType}${osmId}) was made with different inputs`,
        changes,
      );
    }
    saved = savedCounts;
  }
  const engine = createTransliterationEngine({
    batchSize: options.batchSize,
    transliterate: deps.getTransliterate(options.concurrency),
    write: postgres.write,
    warn: deps.warn,
  });
  let processed = 0;
  let wholeFeatureSkips = 0;
  const countsSoFar = (): RunCounts => {
    const skips = engine.getSkipCounts();
    return addCounts(saved, {
      processed,
      totals: engine.getTotals(),
      skips: {
        wholeFeature: wholeFeatureSkips,
        validation: skips.validation,
        emptyResult: skips.emptyResult,
        transliterationError: skips.transliterationError,
      },
      transliterationErrorsByPair: skips.transliterationErrorsByPair,
      ignoredEntries: nominatim.ignoredEntryCounts(),
    });
  };
  const saveProgress = async (position: FeaturePosition | undefined): Promise<void> => {
    await engine.flushAll();
    await confirmDataUnchanged(deps, inputs);
    await lock.confirm();
    if (position) await postgres.saveCheckpoint(position, flags, inputs, countsSoFar());
    else await postgres.deleteCheckpoint();
  };
  const counting = new AbortController();
  let inScope: number | undefined;
  let countFailed = false;
  const counted = postgres
    .countFeatures({ includePoi: options.includePoi, signal: counting.signal })
    .then(
      count => {
        inScope = count;
      },
      (error: unknown) => {
        if (counting.signal.aborted) return;
        countFailed = true;
        progress(
          `Progress: could not count the features in scope, so the progress lines give no total: ${errorMessage(error)}`,
        );
      },
    );
  const pipelineOptions = { prefixed: options.prefixed, targetLangs: options.targetLangs };
  const startedAt = now();
  let nextReportAt = startedAt + PROGRESS_INTERVAL_MS;
  let unsaved: FeaturePosition | undefined;
  let stopped = false;
  try {
    for await (const row of postgres.readFeatures({
      includePoi: options.includePoi,
      after: checkpoint?.position,
    })) {
      if (stopSignal?.aborted) {
        stopped = true;
        break;
      }
      const feature: Feature = { osmType: row.osmType, osmId: row.osmId, tags: row.tags };
      let plan: PipelineResult;
      try {
        const location =
          row.lat === null || row.lon === null
            ? NO_LOCATION
            : await nominatim.locate(row.lat, row.lon, stopSignal);
        plan = planFeature(feature, location, pipelineOptions);
      } catch (error) {
        if (stopSignal?.aborted && error === stopSignal.reason) {
          stopped = true;
          break;
        }
        throw featureError(feature, error);
      }
      if (plan.noPrimarySource) wholeFeatureSkips++;
      await engine.addFeature(plan);
      processed++;
      unsaved = { osmType: feature.osmType, osmId: feature.osmId };
      if (processed % options.batchSize === 0) {
        await saveProgress(unsaved);
        unsaved = undefined;
      }
      const time = now();
      if (time >= nextReportAt) {
        progress(
          formatProgress({
            done: saved.processed + processed,
            total: inScope,
            counting: inScope === undefined && !countFailed,
            processedThisRun: processed,
            elapsedMs: time - startedAt,
          }),
        );
        nextReportAt = time + PROGRESS_INTERVAL_MS;
      }
    }
    if (!stopped) await saveProgress(undefined);
    else if (unsaved) await saveProgress(unsaved);
  } finally {
    counting.abort();
    await counted;
  }
  const counts = countsSoFar();
  const totals: Record<string, number> = Object.fromEntries(
    (options.targetLangs ?? SUPPORTED_LANGUAGES).map(language => [language, 0]),
  );
  return {
    ...counts,
    totals: addRecords(totals, counts.totals),
    resumed: checkpoint !== undefined,
    stopped,
  };
};

const ignoredKeyRank = (key: string): [number, number] => {
  if (key === "country") return [2, 0];
  if (key === "unknown") return [1, 0];
  const level = Number(key);
  return Number.isFinite(level) ? [0, level] : [1, 0];
};

const compareIgnoredKeys = (a: string, b: string): number => {
  const [groupA, levelA] = ignoredKeyRank(a);
  const [groupB, levelB] = ignoredKeyRank(b);
  return groupA - groupB || levelA - levelB || a.localeCompare(b);
};

export const RESUMED_NOTE =
  "Resumed run: the counts below include the work saved before the resume.";

export const STOPPED_NOTE =
  "Stopped before the end: the counts below cover the work up to the saved position. " +
  "Rerun the same command to resume.";

export const formatSummary = (summary: RunSummary): string => {
  const lines: string[] = [];
  if (summary.stopped) lines.push(STOPPED_NOTE);
  if (summary.resumed) lines.push(RESUMED_NOTE);
  lines.push(`Features processed: ${summary.processed}`, "Names filled per language:");
  const languages = Object.keys(summary.totals).sort();
  if (languages.length === 0) lines.push("  (none)");
  for (const language of languages) lines.push(`  ${language}: ${summary.totals[language]}`);
  lines.push(
    "Skips:",
    `  failed validation: ${summary.skips.validation}`,
    `  no usable source (whole feature): ${summary.skips.wholeFeature}`,
    `  empty transliteration result: ${summary.skips.emptyResult}`,
    `  transliteration error: ${summary.skips.transliterationError}`,
  );
  const pairs = Object.keys(summary.transliterationErrorsByPair).sort();
  if (pairs.length > 0) {
    lines.push("Transliteration errors per language pair:");
    for (const pair of pairs) lines.push(`  ${pair}: ${summary.transliterationErrorsByPair[pair]}`);
  }
  const ignored = Object.keys(summary.ignoredEntries).sort(compareIgnoredKeys);
  if (ignored.length > 0) {
    lines.push(
      "Ignored boundary entries per admin_level, and features without a country boundary " +
        `(under country): ${ignored.map(key => `${key}: ${summary.ignoredEntries[key]}`).join(", ")}`,
    );
  }
  return `${lines.join("\n")}\n`;
};

const UNAVAILABLE_SYSTEM_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EAI_AGAIN",
  "ENOTFOUND",
]);

const UNAVAILABLE_SQLSTATES = new Set(["57P01", "57P02", "57P03", "53300", "55P03"]);

const UNAVAILABLE_PG_MESSAGES = new Set([
  "Connection terminated unexpectedly",
  "Connection terminated due to connection timeout",
  "timeout exceeded when trying to connect",
  "Client has encountered a connection error and is not queryable",
]);

const isUnavailableError = (error: Error): boolean => {
  if (error instanceof NominatimUnavailableError) return true;
  if (UNAVAILABLE_PG_MESSAGES.has(error.message)) return true;
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  if (typeof code !== "string") return false;
  if (code === "ENOENT") return syscall === "connect";
  return (
    UNAVAILABLE_SYSTEM_CODES.has(code) ||
    UNAVAILABLE_SQLSTATES.has(code) ||
    (/^08[0-9A-Z]{3}$/.test(code) && code !== "08P01")
  );
};

const errorsWithin = (error: unknown): Error[] => {
  const found: Error[] = [];
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const next = pending.pop();
    if (!(next instanceof Error) || found.includes(next)) continue;
    found.push(next);
    pending.push(next.cause);
    if (next instanceof AggregateError) pending.push(...next.errors);
  }
  return found;
};

export const exitCodeFor = (error: unknown): number => {
  const errors = errorsWithin(error);
  if (errors.some(inner => inner instanceof UsageError)) return EXIT_CODES.usage;
  if (errors.some(isUnavailableError)) return EXIT_CODES.unavailable;
  return EXIT_CODES.failed;
};

export const UNAVAILABLE_NOTE =
  "This looks temporary: rerun the same command later; it continues from the last saved position, if there is one.";

const processIo: MainIo = {
  stdout: text => process.stdout.write(text),
  stderr: text => process.stderr.write(text),
  setExitCode: code => {
    process.exitCode = code;
  },
  onStopSignal: listener => {
    const handlers = new Map<StopSignal, () => void>();
    const remove = () => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    };
    for (const signal of STOP_SIGNALS) {
      const handler = () => {
        remove();
        listener(signal);
      };
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
    return remove;
  },
};

export const exitCodeForSignal = (signal: StopSignal): number => 128 + os.constants.signals[signal];

const stoppingNote = (signal: StopSignal): string =>
  `Got ${signal}: stopping once the current feature is done and the position is saved, ` +
  `then printing the summary. ${signal === "SIGINT" ? "Press Ctrl+C" : `Send ${signal}`} again ` +
  "to stop at once (the position saved last is kept).\n";

export const main = async (
  args: readonly string[] = process.argv.slice(2),
  io: MainIo = processIo,
): Promise<void> => {
  let options: CliOptions;
  try {
    const parsed = parseFlags(args);
    if (parsed.help) {
      io.stdout(USAGE);
      io.setExitCode(EXIT_CODES.ok);
      return;
    }
    options = parsed.options;
  } catch (error) {
    io.stderr(`Error: ${errorMessage(error)}\nRun with --help to see the usage.\n`);
    io.setExitCode(EXIT_CODES.usage);
    return;
  }
  let postgres: PostgresAdapter | undefined;
  let pool: TransliterationPool | undefined;
  const stopping = new AbortController();
  let stopSignal: StopSignal | undefined;
  const stopListening = io.onStopSignal?.(signal => {
    stopSignal = signal;
    io.stderr(stoppingNote(signal));
    stopping.abort(new Error(`Stopped by ${signal}`));
  });
  try {
    postgres = createPostgresAdapter({ dbUrl: options.dbUrl });
    postgres.pool.on("error", () => undefined);
    const warn = (line: string) => io.stderr(`${line}\n`);
    const nominatim = createNominatimAdapter({
      nominatimUrl: options.nominatimUrl,
      findCountryBoundary: postgres.findCountryBoundary,
      warn,
    });
    const summary = await run(options, {
      nominatim,
      postgres,
      installedPackages: readInstalledPackages(),
      getTransliterate: concurrency => {
        if (concurrency <= 1) return libraryTransliterateFunction;
        pool = createTransliterationPool({ concurrency });
        return pool.transliterate;
      },
      warn,
      stopSignal: stopping.signal,
      progress: warn,
    });
    stopListening?.();
    io.stdout(formatSummary(summary));
    io.setExitCode(
      summary.stopped && stopSignal !== undefined ? exitCodeForSignal(stopSignal) : EXIT_CODES.ok,
    );
  } catch (error) {
    const exitCode = exitCodeFor(error);
    const note = exitCode === EXIT_CODES.unavailable ? `${UNAVAILABLE_NOTE}\n` : "";
    io.stderr(`Error: ${errorMessage(error)}\n${note}`);
    io.setExitCode(exitCode);
  } finally {
    stopListening?.();
    await pool?.close().catch(() => undefined);
    await postgres?.close().catch(() => undefined);
  }
};
