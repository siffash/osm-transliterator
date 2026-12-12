import { constants, type Stats, type WriteStream } from "node:fs";
import { link, lstat, open, stat, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import {
  COPIED_HEADER_OPTIONS,
  createOsmiumAdapter,
  type OsmiumAdapter,
  OsmiumFailedError,
  OsmiumMissingError,
} from "./adapter/osmium";
import { createOplMerge, FileMismatchError, type OplMergeStats } from "./adapter/opl";
import { createBoundingBoxPatch } from "./adapter/pbf-header";
import {
  createPostgresAdapter,
  type ExportLock,
  type ExportSnapshot,
  type ImportInfo,
  type PostgresAdapter,
} from "./adapter/postgres";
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
  UsageError,
} from "./cli-common";

export type ExportOptions = { dbUrl: string; input: string; output: string };

export type ParsedExportArgs = { help: true } | { help: false; options: ExportOptions };

export type ExportDeps = {
  postgres: Pick<PostgresAdapter, "lockExport" | "openExportSnapshot">;
  osmium: OsmiumAdapter;
  stopSignal?: AbortSignal;
  progress?: (line: string) => void;
  progressIntervalMs?: number;
};

export type ExportSummary = {
  output: string;
  objects: number;
  changed: number;
  added: number;
  plain: number;
};

export const EXPORT_PROGRESS_INTERVAL_MS = 30_000;

export const EXPORT_USAGE_LINE = `osm-transliterator export --db-url <connection-string> --input <file>
                                 --output <file>`;

export const EXPORT_USAGE = `Usage: ${EXPORT_USAGE_LINE}

Writes a copy of the .osm.pbf file that the features table was imported from, with
the generated names added: every name:<lang>:x-translit (and name:sr-Latn:x-translit)
tag that the table has and the file lacks. Where an object then has such a tag but
no plain name:<lang> (or name:sr-Latn), its value goes under the plain key too.
Every other tag, object and coordinate is copied unchanged. Run it once a run has
finished. The output is for your own maps and tiles; never upload it to
openstreetmap.org.

Flags:
  --db-url <connection-string>   PostgreSQL connection string (required); leave the
                                 password out and give it in ~/.pgpass or PGPASSWORD
  --input <file>                 The file osm2pgsql imported into the features table
                                 (required)
  --output <file>                The .pbf file to write; it must not exist yet (required)
  --help                         Print this usage and exit

Needs osmium (osmium-tool) on PATH. A progress line goes to stderr every 30 seconds.
Ctrl+C (or SIGTERM) stops the export without writing the output file.

Exit codes:
  0    written, or --help
  1    the input file does not match the features table, a run is unfinished,
       osmium failed, or another error that needs a fix
  2    invalid flags, a missing input file, or an output file that already exists
  3    the database could not be reached; rerun later
  130  stopped by Ctrl+C (SIGINT); no output file was written
  143  the same, for SIGTERM
`;

const SORTING_HEADER = { sorting: "Type_then_ID" };

const SETUP_STEP_2 = "README, Setup step 2";

export const parseExportFlags = (args: readonly string[]): ParsedExportArgs => {
  if (endOfFlags(args).includes("--help")) return { help: true };
  const { values, tokens } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    tokens: true,
    options: {
      "db-url": { type: "string" },
      input: { type: "string" },
      output: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  rejectRepeatedFlags(tokens);
  const options: ExportOptions = {
    dbUrl: requireValue("db-url", values["db-url"]),
    input: requireValue("input", values.input),
    output: requireValue("output", values.output),
  };
  if (!options.output.toLowerCase().endsWith(".pbf")) {
    throw new Error(
      `--output must name a .pbf file (the output is always PBF), got "${options.output}"`,
    );
  }
  return { help: false, options };
};

const codeOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

const statOf = async (
  read: (path: string) => Promise<Stats>,
  path: string,
): Promise<Stats | undefined> => {
  try {
    return await read(path);
  } catch (error) {
    if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return undefined;
    throw error;
  }
};

type Paths = { input: string; output: string; temporary: string };

const leftoverError = (path: string): UsageError =>
  new UsageError(
    `${path} already exists, probably left behind by an export that was stopped at once: delete it, then rerun`,
  );

const checkFiles = async ({ input, output }: ExportOptions): Promise<Paths> => {
  const paths = {
    input: resolve(input),
    output: resolve(output),
    temporary: `${resolve(output)}.tmp`,
  };
  const inputStat = await statOf(stat, paths.input);
  if (inputStat === undefined) throw new UsageError(`--input ${input}: no such file`);
  if (!inputStat.isFile()) throw new UsageError(`--input ${input} is not a file`);
  if ((await statOf(lstat, paths.output)) !== undefined) {
    throw new UsageError(
      `--output ${output} already exists: choose another name, or delete it first`,
    );
  }
  const folder = dirname(paths.output);
  const folderStat = await statOf(stat, folder);
  if (folderStat === undefined) {
    throw new UsageError(`--output ${output}: the folder ${folder} does not exist`);
  }
  if (!folderStat.isDirectory()) {
    throw new UsageError(`--output ${output}: ${folder} is not a folder`);
  }
  if ((await statOf(lstat, paths.temporary)) !== undefined) throw leftoverError(paths.temporary);
  return paths;
};

const checkImport = (info: ImportInfo): string => {
  if (info.featuresTable === undefined) {
    throw new Error(`This database has no features table: import it first (${SETUP_STEP_2}).`);
  }
  if (!info.hasOsm2pgsqlProperties) {
    throw new Error(
      "This database has no osm2pgsql_properties table, so the export cannot check that the " +
        `input file is the one features was imported from: import features with osm2pgsql 1.9 or later (${SETUP_STEP_2}).`,
    );
  }
  const date = info.dataDate === undefined ? undefined : normalizeDate(info.dataDate);
  if (date === undefined) {
    throw new Error(
      `osm2pgsql_properties has no usable current_timestamp (${info.dataDate === undefined ? "no such row" : JSON.stringify(info.dataDate)}): ` +
        `re-import features with osm2pgsql 1.9 or later (${SETUP_STEP_2}).`,
    );
  }
  return date;
};

const checkNoUnfinishedRun = (snapshot: ExportSnapshot): void => {
  if (snapshot.checkpoint === undefined) return;
  throw new Error(
    `A run is unfinished: its checkpoint in osm_transliterator_checkpoint is ${describeCheckpointPosition(snapshot.checkpoint)}, ` +
      "so features holds only part of the names. Rerun the same osm-transliterator command " +
      "to finish the run, then export.",
  );
};

const checkSameData = (stats: OplMergeStats, dataDate: string): void => {
  if (stats.newestTimestamp === undefined) {
    throw new FileMismatchError(
      "The input file has no object timestamps, so it is not the file osm2pgsql imported.",
    );
  }
  const fileDate = normalizeDate(stats.newestTimestamp);
  if (fileDate !== dataDate) {
    throw new FileMismatchError(
      "The input file holds data of a different date from features, so it is not the file osm2pgsql imported.\n" +
        `  input file (newest object):                         ${fileDate ?? stats.newestTimestamp}\n` +
        `  features (osm2pgsql_properties current_timestamp): ${dataDate}`,
    );
  }
};

const TYPE_NAMES = { N: "nodes", W: "ways", R: "relations" } as const;

const formatCount = (count: number): string => count.toLocaleString("en-US");

export const formatExportProgress = (stats: OplMergeStats): string =>
  `Progress: ${formatCount(stats.objects)} objects copied` +
  (stats.lastType === undefined ? "" : ` (now at ${TYPE_NAMES[stats.lastType]})`) +
  `, ${formatCount(stats.changed)} of them with new names so far`;

const isProcessFailure = (error: unknown): boolean =>
  error instanceof OsmiumFailedError || error instanceof OsmiumMissingError;

const createTemporary = async (path: string): Promise<WriteStream> => {
  try {
    const handle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o644,
    );
    return handle.createWriteStream({ flush: true });
  } catch (error) {
    if (codeOf(error) === "EEXIST") throw leftoverError(path);
    throw error;
  }
};

type CopyPlan = {
  input: string;
  file: WriteStream;
  snapshot: ExportSnapshot;
  headerOptions: Record<string, string>;
  locationsOnWays: boolean;
  box: Parameters<typeof createBoundingBoxPatch>[0];
  status: { line: () => string };
};

const copy = async (
  deps: ExportDeps,
  { input, file, snapshot, headerOptions, locationsOnWays, box, status }: CopyPlan,
): Promise<OplMergeStats> => {
  const { stopSignal } = deps;
  const controller = new AbortController();
  const stop = () => controller.abort(stopSignal?.reason);
  stopSignal?.addEventListener("abort", stop, { once: true });
  const errors: unknown[] = [];
  const fail = (error: unknown) => {
    errors.push(error);
    controller.abort(error);
  };
  try {
    if (stopSignal?.aborted) throw stopSignal.reason;
    const reader = deps.osmium.startReader(input, controller.signal, locationsOnWays);
    const writer = deps.osmium.startWriter(headerOptions, controller.signal, locationsOnWays);
    const stdin = writer.stdin;
    if (stdin === undefined) throw new Error("osmium cat (writing the output file) has no input");
    const merge = createOplMerge({
      features: snapshot.readNamedFeatures(),
      locationsOnWays,
      beforeEnd: () => reader.done,
    });
    status.line = () => formatExportProgress(merge.stats);
    const tasks = [
      pipeline(reader.stdout, merge.transform, stdin, { signal: controller.signal }),
      pipeline(writer.stdout, createBoundingBoxPatch(box), file, { signal: controller.signal }),
      reader.done,
      writer.done,
    ];
    await Promise.allSettled(tasks.map(task => task.catch(fail)));
    if (stopSignal?.aborted) throw stopSignal.reason;
    if (errors.length > 0) throw errors.find(isProcessFailure) ?? errors[0];
    return merge.stats;
  } finally {
    stopSignal?.removeEventListener("abort", stop);
    controller.abort();
    if (!file.closed) {
      file.destroy();
      await new Promise(resolveClose => file.once("close", resolveClose));
    }
  }
};

const removeQuietly = async (path: string): Promise<void> => {
  await unlink(path).catch(() => undefined);
};

const publish = async (paths: Paths, output: string): Promise<void> => {
  try {
    await link(paths.temporary, paths.output);
  } catch (error) {
    if (codeOf(error) === "EEXIST") {
      throw new UsageError(
        `--output ${output} was created by something else while the export ran: choose another name, or delete it first`,
      );
    }
    throw error;
  }
  await unlink(paths.temporary);
};

export const runExport = async (
  options: ExportOptions,
  deps: ExportDeps,
): Promise<ExportSummary> => {
  const { stopSignal, progress, progressIntervalMs = EXPORT_PROGRESS_INTERVAL_MS } = deps;
  const paths = await checkFiles(options);
  const info = await deps.osmium.readFileInfo(paths.input, stopSignal);
  if (info.withHistory) {
    throw new Error(
      `--input ${options.input} is a history file (several versions of each object): ` +
        "osm2pgsql cannot have imported it into features.",
    );
  }
  const headerOptions: Record<string, string> = { ...SORTING_HEADER };
  for (const name of COPIED_HEADER_OPTIONS) {
    const value = info.options[name];
    if (value !== undefined) headerOptions[name] = value;
  }
  stopSignal?.throwIfAborted();
  const status = { line: () => "Progress: acquiring the shared run lock" };
  const timer = progress && setInterval(() => progress(status.line()), progressIntervalMs);
  timer?.unref();
  let lock: ExportLock | undefined;
  let snapshot: ExportSnapshot | undefined;
  let created = false;
  try {
    lock = await deps.postgres.lockExport();
    if (!lock.acquired) throw lockedError(lock.holderPid);
    status.line = () => "Progress: checking the database import and checkpoint";
    snapshot = await deps.postgres.openExportSnapshot();
    const dataDate = checkImport(snapshot.importInfo);
    checkNoUnfinishedRun(snapshot);
    stopSignal?.throwIfAborted();
    status.line = () => "Progress: scanning ways for embedded coordinates";
    const locationsOnWays = await deps.osmium.hasLocationsOnWays(paths.input, info, stopSignal);
    stopSignal?.throwIfAborted();
    status.line = () => "Progress: opening the temporary output file";
    const file = await createTemporary(paths.temporary);
    created = true;
    const stats = await copy(deps, {
      input: paths.input,
      file,
      snapshot,
      headerOptions,
      locationsOnWays,
      box: info.box,
      status,
    });
    checkSameData(stats, dataDate);
    stopSignal?.throwIfAborted();
    status.line = () => "Progress: publishing the output file";
    await publish(paths, options.output);
    created = false;
    return {
      output: options.output,
      objects: stats.objects,
      changed: stats.changed,
      added: stats.added,
      plain: stats.plain,
    };
  } finally {
    clearInterval(timer);
    if (created) await removeQuietly(paths.temporary);
    await snapshot?.close().catch(() => undefined);
    if (lock?.acquired) await lock.release().catch(() => undefined);
  }
};

export const formatExportSummary = (summary: ExportSummary): string =>
  [
    `Wrote ${summary.output}`,
    `Objects copied: ${summary.objects}`,
    `Features with new names: ${summary.changed}`,
    `Name tags added: ${summary.added}`,
    `Plain name tags added: ${summary.plain}`,
    "",
  ].join("\n");

export const EXPORT_UNAVAILABLE_NOTE =
  "This looks temporary: rerun the same command later. No output file was written.";

const exportStoppingNote = (signal: StopSignal): string =>
  `Got ${signal}: stopping the export without writing the output file. ` +
  `${signal === "SIGINT" ? "Press Ctrl+C" : `Send ${signal}`} again to stop at once.\n`;

export const mainExport = async (
  args: readonly string[],
  io: MainIo = processIo,
): Promise<void> => {
  let options: ExportOptions;
  try {
    const parsed = parseExportFlags(args);
    if (parsed.help) {
      io.stdout(EXPORT_USAGE);
      io.setExitCode(EXIT_CODES.ok);
      return;
    }
    options = parsed.options;
  } catch (error) {
    io.stderr(
      `Error: ${errorMessage(error)}\nRun osm-transliterator export --help to see the usage.\n`,
    );
    io.setExitCode(EXIT_CODES.usage);
    return;
  }
  let postgres: PostgresAdapter | undefined;
  const stopping = new AbortController();
  let stopSignal: StopSignal | undefined;
  const stopListening = io.onStopSignal?.(signal => {
    stopSignal = signal;
    io.stderr(exportStoppingNote(signal));
    stopping.abort(new Error(`Stopped by ${signal}`));
  });
  try {
    postgres = createPostgresAdapter({ dbUrl: options.dbUrl });
    postgres.pool.on("error", () => undefined);
    const summary = await runExport(options, {
      postgres,
      osmium: createOsmiumAdapter(),
      stopSignal: stopping.signal,
      progress: line => io.stderr(`${line}\n`),
    });
    stopListening?.();
    io.stdout(formatExportSummary(summary));
    io.setExitCode(EXIT_CODES.ok);
  } catch (error) {
    if (stopSignal !== undefined) {
      io.stderr(`Stopped by ${stopSignal}: no output file was written.\n`);
      io.setExitCode(exitCodeForSignal(stopSignal));
      return;
    }
    const exitCode = exitCodeFor(error);
    const note = exitCode === EXIT_CODES.unavailable ? `${EXPORT_UNAVAILABLE_NOTE}\n` : "";
    io.stderr(`Error: ${errorMessage(error)}\n${note}`);
    io.setExitCode(exitCode);
  } finally {
    stopListening?.();
    await postgres?.close().catch(() => undefined);
  }
};
