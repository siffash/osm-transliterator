import { availableParallelism } from "node:os";
import { parseArgs } from "node:util";
import { type Language, transliterate as libraryTransliterate } from "transliterate-any-to-any";
import type { Located } from "./adapter/boundaries";
import { readInstalledPackages } from "./adapter/installed-packages";
import {
  type CheckpointFlags,
  type CheckpointPosition,
  createPostgresAdapter,
  type FeaturePosition,
  type FeatureRow,
  type PostgresAdapter,
  type RunLock,
  type RunLocator,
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
import {
  describeCheckpointPosition,
  endOfFlags,
  errorMessage,
  EXIT_CODES,
  exitCodeFor,
  exitCodeForSignal,
  lockedError,
  type MainIo,
  normalizeDate,
  processIo,
  rejectRepeatedFlags,
  requireValue,
  type StopSignal,
  UNAVAILABLE_NOTE,
  UsageError,
} from "./cli-common";
import { EXPORT_USAGE_LINE, mainExport } from "./export";
import { LOAD_COUNTRY_GRID_USAGE_LINE, mainLoadCountryGrid } from "./load-country-grid";
import { type Feature, planFeature, type PipelineResult } from "./index";
import { lookAhead } from "./look-ahead";

export {
  EXIT_CODES,
  exitCodeFor,
  exitCodeForSignal,
  type MainIo,
  STOP_SIGNALS,
  type StopSignal,
  UNAVAILABLE_NOTE,
  UsageError,
} from "./cli-common";

export type CliOptions = {
  dbUrl: string;
  includePoi: boolean;
  targetLangs?: Language[];
  batchSize: number;
  concurrency: number;
};

export type ParsedArgs =
  | { help: true }
  | { help: false; version: true }
  | { help: false; version: false; options: CliOptions };

export const DEFAULT_BATCH_SIZE = 500;
export const DEFAULT_CONCURRENCY = 4;

export const USAGE = `Usage: osm-transliterator --db-url <connection-string> [options]
       ${EXPORT_USAGE_LINE}
       ${LOAD_COUNTRY_GRID_USAGE_LINE}

Fills in missing names of OpenStreetMap features in a PostgreSQL database, under
name:<lang>:x-translit (name:sr-Latn:x-translit for Serbian), so they stay apart from
human ones. The region of each feature comes from the administrative boundaries in the
same table, and its country also from a country_osm_grid table, which the
load-country-grid command loads into the same database once (see osm-transliterator
load-country-grid --help). The export command writes the names into a copy of the
.osm.pbf file; see osm-transliterator export --help.

Flags:
  --db-url <connection-string>   PostgreSQL connection string (required); leave the
                                 password out and give it in ~/.pgpass or PGPASSWORD
  --include-poi                  Also process POI classes (default: off)
  --target-langs <list>          Comma-separated subset of the 52 languages, e.g. fr,de,sr
                                 (default: all 52)
  --batch-size <n>               Features per batch: their names are transliterated and
                                 written together, in one statement, and the position is
                                 saved after each batch (default: ${DEFAULT_BATCH_SIZE})
  --concurrency <n>              Worker threads for transliteration only; 1 = no worker
                                 threads (default: ${DEFAULT_CONCURRENCY})
  --help                         Print this usage and exit
  --version                      Print the version of osm-transliterator and of the
                                 packages a resume must find unchanged, and exit

A progress line goes to stderr every 30 seconds. Ctrl+C (or SIGTERM) stops after the
current feature, saves the position and prints the summary; a second Ctrl+C stops
at once.

Exit codes:
  0    finished, or --help or --version
  1    stopped by an error that needs a fix before rerunning
  2    invalid flags, or flags that differ from the saved checkpoint
  3    the database could not be reached, or another session kept features
       locked; rerun later to resume
  130  stopped by Ctrl+C (SIGINT) after saving the position; rerun to resume
  143  the same, for SIGTERM
`;

const ALL_LANGUAGES_KEY = [...SUPPORTED_LANGUAGES].sort().join(",");

export const normalizeTargetLangs = (value: string): Language[] | undefined => {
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
  const normalized = [...new Set(items.map(item => item.toLowerCase()))]
    .filter(isSupportedLanguage)
    .sort();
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

export const parseFlags = (args: readonly string[]): ParsedArgs => {
  const flags = endOfFlags(args);
  if (flags.includes("--help")) return { help: true };
  if (flags.includes("--version")) return { help: false, version: true };
  const { values, tokens } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    tokens: true,
    options: {
      "db-url": { type: "string" },
      "include-poi": { type: "boolean", default: false },
      "target-langs": { type: "string" },
      "batch-size": { type: "string" },
      concurrency: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  rejectRepeatedFlags(tokens);
  const targetLangsFlag = values["target-langs"];
  const options: CliOptions = {
    dbUrl: requireValue("db-url", values["db-url"]),
    includePoi: values["include-poi"],
    batchSize: parsePositiveInteger("batch-size", values["batch-size"], DEFAULT_BATCH_SIZE),
    concurrency: parsePositiveInteger("concurrency", values.concurrency, DEFAULT_CONCURRENCY),
  };
  if (targetLangsFlag !== undefined) {
    const targetLangs = normalizeTargetLangs(targetLangsFlag);
    if (targetLangs) options.targetLangs = targetLangs;
  }
  return { help: false, version: false, options };
};

export type RunOptions = Pick<
  CliOptions,
  "includePoi" | "targetLangs" | "batchSize" | "concurrency"
>;

export type RunDeps = {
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
    | "openLocator"
    | "lockRun"
  >;
  installedPackages: readonly string[];
  getTransliterate: (concurrency: number) => Transliterate;
  warn: Warn;
  stopSignal?: AbortSignal;
  progress?: (line: string) => void;
  now?: () => number;
  cores?: number;
};

export type RunInputs = {
  dataDate: string;
  featuresTable: number;
  countryGrid: number | null;
  packages: string[];
};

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
  finishingBatch?: boolean;
  processedThisRun: number;
  elapsedMs: number;
  heldUpShare?: number;
  concurrency?: number;
  cores?: number;
};

export const PROGRESS_INTERVAL_MS = 30_000;

export const LOCATE_BATCH_SIZE = 1000;

const BATCHES_LOCATED_AHEAD = 1;

const INVALID_BOUNDARIES_LISTED = 20;

export const NO_COUNTRY_GRID_WARNING =
  "This database has no country_osm_grid table, so a feature outside every complete country " +
  "boundary in features gets no country. Load it with osm-transliterator load-country-grid " +
  "(README, Setup step 3).";

export const HELD_UP_HINT_PERCENT = 10;

const CHECKPOINT_TABLE = "osm_transliterator_checkpoint";

export const libraryTransliterateFunction: Transliterate = (texts, options) =>
  libraryTransliterate(texts, options);

const checkpointFlagsOf = ({ includePoi, targetLangs }: RunOptions): CheckpointFlags => ({
  includePoi,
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
  sameTargetLangs(saved.targetLangs, current.targetLangs);

const describeTargetLangs = (targetLangs: unknown): string => {
  if (targetLangs === null || targetLangs === undefined) return "no --target-langs (all 52)";
  return Array.isArray(targetLangs)
    ? `--target-langs ${targetLangs.join(",")}`
    : `--target-langs ${JSON.stringify(targetLangs)}`;
};

const describeFlags = ({ includePoi, targetLangs }: CheckpointFlags): string =>
  [
    includePoi === true ? "--include-poi" : "no --include-poi",
    describeTargetLangs(targetLangs),
  ].join(", ");

const flagMismatchError = (
  position: CheckpointPosition,
  saved: CheckpointFlags,
  current: CheckpointFlags,
): Error =>
  new UsageError(
    `The saved checkpoint in ${CHECKPOINT_TABLE} (${describeCheckpointPosition(position)}) was made with different flags.\n` +
      `  Saved:    ${describeFlags(saved)}\n` +
      `  This run: ${describeFlags(current)}\n` +
      `Either rerun with the original flags to resume, or delete the checkpoint row ` +
      `(DELETE FROM ${CHECKPOINT_TABLE};) to start from the beginning.`,
  );

const SETUP_STEP_2 = "README, Setup step 2";

const readDataInputs = async ({ postgres }: RunDeps): Promise<Omit<RunInputs, "packages">> => {
  const info = await postgres.readImportInfo();
  if (info.featuresTable === undefined) {
    throw new Error(`This database has no features table: import it first (${SETUP_STEP_2}).`);
  }
  if (!info.hasOsm2pgsqlProperties) {
    throw new Error(
      "This database has no osm2pgsql_properties table, so the date of the data in features " +
        `cannot be recorded: import features with osm2pgsql 1.9 or later (${SETUP_STEP_2}).`,
    );
  }
  const featuresDate = info.dataDate === undefined ? undefined : normalizeDate(info.dataDate);
  if (featuresDate === undefined) {
    throw new Error(
      `osm2pgsql_properties has no usable current_timestamp (${info.dataDate === undefined ? "no such row" : JSON.stringify(info.dataDate)}): ` +
        `re-import features with osm2pgsql 1.9 or later (${SETUP_STEP_2}).`,
    );
  }
  return {
    dataDate: featuresDate,
    featuresTable: info.featuresTable,
    countryGrid: info.countryGrid ?? null,
  };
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
      `data date of features: was ${describeSaved(saved.dataDate)}, now ${current.dataDate}`,
    );
  }
  if (saved.countryGrid !== current.countryGrid) {
    changes.push(
      saved.countryGrid === null
        ? "country_osm_grid: there was none, now there is one"
        : current.countryGrid === null
          ? "country_osm_grid: there was one, now there is none"
          : "country_osm_grid is not the same table any more: it was loaded again",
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

export const OWN_PACKAGE = "osm-transliterator";

export const formatVersion = (packages: readonly string[]): string => {
  const byName = versionsByName(packages);
  const own = byName.get(OWN_PACKAGE);
  if (own === undefined) throw new Error(`${OWN_PACKAGE} is not among the installed packages`);
  const others = [...byName.keys()]
    .filter(name => name !== OWN_PACKAGE)
    .sort()
    .map(name => `  ${name} ${describeVersions(byName.get(name))}\n`);
  return (
    `${OWN_PACKAGE} ${describeVersions(own)}\n` +
    (others.length === 0
      ? ""
      : "Packages that can change the names written: a run records them, and its resume\n" +
        `refuses to go on if any of them changed:\n${others.join("")}`)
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

const inputChanges = (saved: Record<string, unknown>, current: RunInputs): string[] => {
  const savedPackages = Array.isArray(saved.packages) ? saved.packages.map(String) : [];
  return [...dataChanges(saved, current), ...packageChanges(savedPackages, current.packages)];
};

const RESTART_ADVICE =
  "Names already written are never replaced, so going on would mix names made from different inputs. " +
  "Either put the saved inputs back and rerun the same command to resume, or start over: " +
  `delete the checkpoint row (DELETE FROM ${CHECKPOINT_TABLE};) and run again on a fresh import of features.`;

const inputsChangedError = (context: string, changes: string[]): Error =>
  new Error(`${context}:\n${changes.map(change => `  ${change}\n`).join("")}${RESTART_ADVICE}`);

const unreadableCheckpointError = (position: CheckpointPosition): Error =>
  new Error(
    `The saved checkpoint in ${CHECKPOINT_TABLE} (${describeCheckpointPosition(position)}) has inputs or counts that cannot be read, ` +
      "so the run cannot resume from it. Delete the checkpoint row " +
      `(DELETE FROM ${CHECKPOINT_TABLE};) and run again on a fresh import of features.`,
  );

const confirmDataUnchanged = async (deps: RunDeps, inputs: RunInputs): Promise<void> => {
  const changes = dataChanges(inputs, await readDataInputs(deps));
  if (changes.length > 0) {
    throw inputsChangedError(
      "The inputs changed during the run (the checkpoint stays at its last saved position)",
      changes,
    );
  }
};

const featureError = ({ osmType, osmId }: Feature, error: unknown): Error =>
  new Error(`${osmType}${osmId}: ${errorMessage(error)}`, { cause: error });

const NOT_LOCATED: Located = { location: { chain: [] }, withoutCountry: false };

async function* inBatches<T>(source: AsyncIterable<T>, size: number): AsyncGenerator<T[]> {
  let batch: T[] = [];
  for await (const item of source) {
    batch.push(item);
    if (batch.length === size) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

const hasPoint = (row: FeatureRow): row is FeatureRow & { lat: number; lon: number } =>
  row.lat !== null && row.lon !== null;

const locateRows = async (
  locator: Pick<RunLocator, "locate">,
  rows: readonly FeatureRow[],
): Promise<Located[]> => {
  const points = rows.filter(hasPoint).map(({ lat, lon }) => ({ lat, lon }));
  const found = points.length === 0 ? [] : await locator.locate(points);
  if (found.length !== points.length) {
    throw new Error(`the locator gave ${found.length} locations for ${points.length} points`);
  }
  let next = 0;
  return rows.map(row => (hasPoint(row) ? found[next++] : NOT_LOCATED));
};

const describeRows = (rows: readonly FeatureRow[]): string => {
  const first = rows[0];
  const last = rows[rows.length - 1];
  const name = (row: FeatureRow) => `${row.osmType}${row.osmId}`;
  return rows.length === 1 ? name(first) : `${name(first)} to ${name(last)}`;
};

const describeInvalid = (ids: readonly string[]): string => {
  const listed = ids.slice(0, INVALID_BOUNDARIES_LISTED).join(", ");
  const more = ids.length - INVALID_BOUNDARIES_LISTED;
  return more > 0 ? `${listed} and ${more} more` : listed;
};

type BatchCounts = { processed: number; wholeFeature: number; ignored: Map<string, number> };

const newBatch = (): BatchCounts => ({ processed: 0, wholeFeature: 0, ignored: new Map() });

export const trackHeldUp = (now: () => number, concurrency: number) => {
  let inFlight = 0;
  let waiting = false;
  let heldMs = 0;
  let since = 0;
  const held = () => inFlight > 0 && (concurrency === 1 || waiting);
  const change = (update: () => void) => {
    const time = now();
    if (held()) heldMs += time - since;
    update();
    since = time;
  };
  return {
    transliterate:
      (transliterate: Transliterate): Transliterate =>
      async (texts, options) => {
        change(() => inFlight++);
        try {
          return await transliterate(texts, options);
        } finally {
          change(() => inFlight--);
        }
      },
    waitFor: async (work: Promise<void>): Promise<void> => {
      change(() => (waiting = true));
      try {
        await work;
      } finally {
        change(() => (waiting = false));
      }
    },
    heldMs: (time: number): number => heldMs + (held() ? time - since : 0),
  };
};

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
  finishingBatch = false,
  processedThisRun,
  elapsedMs,
  heldUpShare,
  concurrency,
  cores,
}: ProgressState): string => {
  const parts: string[] = [];
  const hasRemaining = !finishingBatch && total !== undefined && done < total;
  if (hasRemaining) {
    const percent = Math.floor((done * 1000) / total) / 10;
    parts.push(`${formatCount(done)} of ${formatCount(total)} features (${percent.toFixed(1)}%)`);
  } else if (finishingBatch || total !== undefined) {
    parts.push(`${formatCount(done)} ${done === 1 ? "feature" : "features"} planned`);
  } else {
    parts.push(
      `${formatCount(done)} features done${counting ? " (still counting the features in scope)" : ""}`,
    );
  }
  const perSecond = elapsedMs > 0 ? (processedThisRun * 1000) / elapsedMs : 0;
  if (finishingBatch) {
    parts.push("finishing the final batch");
  } else if (perSecond > 0) {
    parts.push(describeRate(perSecond));
    if (hasRemaining) {
      parts.push(describeTimeLeft(((total - done) / perSecond) * 1000));
    }
  }
  const line = `Progress: ${parts.join(", ")}`;
  const percent = Math.round((heldUpShare ?? 0) * 100);
  if (percent < HELD_UP_HINT_PERCENT || concurrency === undefined) return line;
  const held = `${line} (transliteration held it up ${percent}% of the time`;
  if (cores !== undefined && concurrency + 1 > cores) {
    return `${held}; this machine has no core free for another worker)`;
  }
  return `${held}: try --concurrency ${concurrency + 1})`;
};

type RunProgress = { line: () => string };

export const run = async (options: RunOptions, deps: RunDeps): Promise<RunSummary> => {
  const { postgres, progress } = deps;
  const status: RunProgress = { line: () => "Progress: acquiring the advisory run lock" };
  const timer = progress && setInterval(() => progress(status.line()), PROGRESS_INTERVAL_MS);
  timer?.unref();
  try {
    const lock = await postgres.lockRun();
    if (!lock.acquired) throw lockedError(lock.holderPid);
    try {
      return await runLocked(options, deps, lock, status);
    } finally {
      status.line = () => "Progress: releasing the database locks";
      await lock.release().catch(() => undefined);
    }
  } finally {
    clearInterval(timer);
  }
};

const runLocked = async (
  options: RunOptions,
  deps: RunDeps,
  lock: Pick<Extract<RunLock, { acquired: true }>, "holdFeatures" | "confirm">,
  status: RunProgress,
): Promise<RunSummary> => {
  const { postgres } = deps;
  const flags = checkpointFlagsOf(options);
  status.line = () => "Progress: checking the database import";
  const inputs: RunInputs = {
    ...(await readDataInputs(deps)),
    packages: [...deps.installedPackages],
  };
  status.line = () => "Progress: waiting for the SHARE lock on features";
  await lock.holdFeatures();
  status.line = () => "Progress: checking the saved checkpoint";
  await postgres.createCheckpointTable();
  const checkpoint = await postgres.readCheckpoint();
  if (checkpoint && !sameFlags(checkpoint.flags, flags)) {
    throw flagMismatchError(checkpoint.position, checkpoint.flags, flags);
  }
  let saved = NO_COUNTS;
  if (checkpoint) {
    const savedCounts = readSavedCounts(checkpoint.counts);
    if (savedCounts === undefined || !isRecord(checkpoint.inputs)) {
      throw unreadableCheckpointError(checkpoint.position);
    }
    const changes = inputChanges(checkpoint.inputs, inputs);
    if (changes.length > 0) {
      throw inputsChangedError(
        `The saved checkpoint in ${CHECKPOINT_TABLE} (${describeCheckpointPosition(checkpoint.position)}) was made with different inputs`,
        changes,
      );
    }
    saved = savedCounts;
  }
  status.line = () => "Progress: building the boundary index";
  const locator = await postgres.openLocator();
  try {
    if (!checkpoint) {
      status.line = () => "Progress: saving the initial checkpoint";
      await confirmDataUnchanged(deps, inputs);
      await lock.confirm();
      await postgres.saveCheckpoint(null, flags, inputs, NO_COUNTS);
    }
    return await runLocated(options, deps, lock, {
      checkpoint,
      saved,
      flags,
      inputs,
      locator,
      status,
    });
  } finally {
    status.line = () => "Progress: closing the boundary index";
    await locator.close().catch(() => undefined);
  }
};

type RunStart = {
  checkpoint: Awaited<ReturnType<RunDeps["postgres"]["readCheckpoint"]>>;
  saved: RunCounts;
  flags: CheckpointFlags;
  inputs: RunInputs;
  locator: RunLocator;
  status: RunProgress;
};

const runLocated = async (
  options: RunOptions,
  deps: RunDeps,
  lock: Pick<Extract<RunLock, { acquired: true }>, "confirm">,
  { checkpoint, saved, flags, inputs, locator, status }: RunStart,
): Promise<RunSummary> => {
  const { postgres, stopSignal } = deps;
  const progress = deps.progress ?? (() => undefined);
  const now = deps.now ?? Date.now;
  if (inputs.countryGrid === null) deps.warn(NO_COUNTRY_GRID_WARNING);
  if (locator.invalid.length > 0) {
    deps.warn(
      `Boundaries left out of the region lookup, as their shape in features is invalid: ${describeInvalid(locator.invalid)}`,
    );
  }
  const heldUp = trackHeldUp(now, options.concurrency);
  const engine = createTransliterationEngine({
    transliterate: heldUp.transliterate(deps.getTransliterate(options.concurrency)),
    write: postgres.write,
    warn: deps.warn,
  });
  let committed = saved;
  let batch = newBatch();
  const takeBatch = (): BatchCounts => {
    const taken = batch;
    batch = newBatch();
    return taken;
  };
  const commit = async (
    position: FeaturePosition | undefined,
    counts: BatchCounts,
  ): Promise<void> => {
    const flushed = await engine.flush();
    const next = addCounts(committed, {
      processed: counts.processed,
      totals: flushed.totals,
      skips: {
        wholeFeature: counts.wholeFeature,
        validation: flushed.validation,
        emptyResult: flushed.emptyResult,
        transliterationError: flushed.transliterationError,
      },
      transliterationErrorsByPair: flushed.transliterationErrorsByPair,
      ignoredEntries: Object.fromEntries(counts.ignored),
    });
    await confirmDataUnchanged(deps, inputs);
    await lock.confirm();
    if (position) await postgres.saveCheckpoint(position, flags, inputs, next);
    else await postgres.deleteCheckpoint();
    committed = next;
  };
  let committing: Promise<void> | undefined;
  let commitFailure: { error: unknown } | undefined;
  const throwCommitFailure = (): void => {
    if (commitFailure) throw commitFailure.error;
  };
  const finishCommit = async (): Promise<void> => {
    const current = committing;
    committing = undefined;
    await current;
  };
  const startCommit = async (position: FeaturePosition): Promise<void> => {
    await heldUp.waitFor(finishCommit());
    const started = commit(position, takeBatch());
    committing = started;
    started.catch((error: unknown) => {
      commitFailure ??= { error };
    });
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
  const pipelineOptions = { targetLangs: options.targetLangs };
  const startedAt = now();
  let lastReport = { at: startedAt, heldMs: 0 };
  let processed = 0;
  let finishingBatch = false;
  status.line = () => {
    const time = now();
    const heldMs = heldUp.heldMs(time);
    const sinceLastReport = time - lastReport.at;
    const heldUpShare = sinceLastReport > 0 ? (heldMs - lastReport.heldMs) / sinceLastReport : 0;
    lastReport = { at: time, heldMs };
    return formatProgress({
      done: saved.processed + processed,
      total: inScope,
      counting: inScope === undefined && !countFailed,
      finishingBatch,
      processedThisRun: processed,
      elapsedMs: time - startedAt,
      heldUpShare,
      concurrency: options.concurrency,
      cores: deps.cores ?? availableParallelism(),
    });
  };
  let unsaved: FeaturePosition | undefined;
  let stopped = false;
  const located = lookAhead(
    inBatches(
      postgres.readFeatures({
        includePoi: options.includePoi,
        after: checkpoint?.position ?? undefined,
      }),
      LOCATE_BATCH_SIZE,
    ),
    BATCHES_LOCATED_AHEAD + 1,
    rows => locateRows(locator, rows),
    stopSignal,
  );
  try {
    features: for await (const { item: rows, result } of located) {
      throwCommitFailure();
      if (stopSignal?.aborted) {
        stopped = true;
        break;
      }
      let locations: Located[];
      try {
        locations = await result;
      } catch (error) {
        if (stopSignal?.aborted && error === stopSignal.reason) {
          stopped = true;
          break;
        }
        throw new Error(`Finding the boundaries of ${describeRows(rows)}: ${errorMessage(error)}`, {
          cause: error,
        });
      }
      for (const [index, row] of rows.entries()) {
        throwCommitFailure();
        if (stopSignal?.aborted) {
          stopped = true;
          break features;
        }
        const feature: Feature = { osmType: row.osmType, osmId: row.osmId, tags: row.tags };
        const found = locations[index];
        let plan: PipelineResult;
        try {
          plan = planFeature(feature, found.location, pipelineOptions);
        } catch (error) {
          throw featureError(feature, error);
        }
        engine.addFeature(plan);
        batch.processed++;
        if (plan.noPrimarySource) batch.wholeFeature++;
        if (found.withoutCountry) {
          batch.ignored.set("country", (batch.ignored.get("country") ?? 0) + 1);
        }
        processed++;
        unsaved = { osmType: feature.osmType, osmId: feature.osmId };
        if (processed % options.batchSize === 0) {
          await startCommit(unsaved);
          unsaved = undefined;
        }
      }
    }
    finishingBatch = true;
    await heldUp.waitFor(finishCommit());
    if (!stopped) await heldUp.waitFor(commit(undefined, takeBatch()));
    else if (unsaved) await heldUp.waitFor(commit(unsaved, takeBatch()));
  } catch (error) {
    await committing?.catch(() => undefined);
    throw commitFailure?.error ?? error;
  } finally {
    counting.abort();
    await counted;
  }
  const totals: Record<string, number> = Object.fromEntries(
    (options.targetLangs ?? SUPPORTED_LANGUAGES).map(language => [language, 0]),
  );
  return {
    ...committed,
    totals: addRecords(totals, committed.totals),
    resumed: checkpoint !== undefined,
    stopped,
  };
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
    "Skipped:",
    `  names whose source text failed the check for its language: ${summary.skips.validation}`,
    `  features with no usable source name: ${summary.skips.wholeFeature}`,
    `  names whose transliteration came back empty: ${summary.skips.emptyResult}`,
    `  names whose transliteration failed: ${summary.skips.transliterationError}`,
  );
  const pairs = Object.keys(summary.transliterationErrorsByPair).sort();
  if (pairs.length > 0) {
    lines.push("Failed transliterations per language pair:");
    for (const pair of pairs) lines.push(`  ${pair}: ${summary.transliterationErrorsByPair[pair]}`);
  }
  const { country } = summary.ignoredEntries;
  if (country !== undefined) lines.push(`Features without a country boundary: ${country}`);
  return `${lines.join("\n")}\n`;
};

const stoppingNote = (signal: StopSignal): string =>
  `Got ${signal}: stopping once the current feature is done and the position is saved, ` +
  `then printing the summary. ${signal === "SIGINT" ? "Press Ctrl+C" : `Send ${signal}`} again ` +
  "to stop at once (the position saved last is kept).\n";

export const main = async (
  args: readonly string[] = process.argv.slice(2),
  io: MainIo = processIo,
): Promise<void> => {
  if (args[0] === "export") {
    await mainExport(args.slice(1), io);
    return;
  }
  if (args[0] === "load-country-grid") {
    await mainLoadCountryGrid(args.slice(1), io);
    return;
  }
  let parsed: ParsedArgs;
  try {
    parsed = parseFlags(args);
  } catch (error) {
    io.stderr(`Error: ${errorMessage(error)}\nRun with --help to see the usage.\n`);
    io.setExitCode(EXIT_CODES.usage);
    return;
  }
  if (parsed.help) {
    io.stdout(USAGE);
    io.setExitCode(EXIT_CODES.ok);
    return;
  }
  if (parsed.version) {
    try {
      io.stdout(formatVersion(readInstalledPackages()));
      io.setExitCode(EXIT_CODES.ok);
    } catch (error) {
      io.stderr(`Error: ${errorMessage(error)}\n`);
      io.setExitCode(EXIT_CODES.failed);
    }
    return;
  }
  const { options } = parsed;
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
    const summary = await run(options, {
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
