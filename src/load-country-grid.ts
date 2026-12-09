import { parseArgs } from "node:util";
import pg from "pg";
import {
  type CountryGrid,
  downloadWheel,
  GRID_PACKAGE,
  GRID_WHEEL_SIZE,
  GRID_WHEEL_URL,
  type GridRow,
  HttpStatusError,
  readCountryGrid,
  readWheelFile,
} from "./adapter/country-grid-file";
import { connectionConfig, RUN_LOCK_KEY } from "./adapter/postgres";
import {
  endOfFlags,
  errorMessage,
  EXIT_CODES,
  exitCodeFor,
  exitCodeForSignal,
  type MainIo,
  processIo,
  rejectRepeatedFlags,
  requireValue,
  type StopSignal,
} from "./cli-common";

export type LoadCountryGridOptions = { dbUrl: string; wheel?: string };

export type ParsedLoadCountryGridArgs =
  { help: true } | { help: false; options: LoadCountryGridOptions };

export type GridDatabase = Pick<pg.Client, "query">;

export type LoadCountryGridDeps = {
  readWheel: () => Promise<Buffer>;
  wheelSha256?: string;
  database: GridDatabase;
  stopSignal?: AbortSignal;
  progress?: (line: string) => void;
};

export type LoadCountryGridSummary = { rows: number; dataDate: string };

export const LOAD_COUNTRY_GRID_USAGE_LINE = `osm-transliterator load-country-grid --db-url <connection-string>
                                 [--wheel <file>]`;

export const LOAD_COUNTRY_GRID_USAGE = `Usage: ${LOAD_COUNTRY_GRID_USAGE_LINE}

Loads Nominatim's country grid into the table country_osm_grid of the database: a
simplified shape of every country, made from OpenStreetMap data by the Nominatim
project (licence ODbL). It gives a feature its country on a regional extract, which
holds no complete country boundary. Load it once, before the first run.

The grid ships in Nominatim's Python package ${GRID_PACKAGE}, a 15 MB file that
this command downloads from PyPI and checks against its known SHA-256. Nothing is
installed and nothing is kept on disk. Without network access, download the file
elsewhere and give it with --wheel:
  ${GRID_WHEEL_URL}

Flags:
  --db-url <connection-string>   PostgreSQL connection string (required); leave the
                                 password out and give it in ~/.pgpass or PGPASSWORD
  --wheel <file>                 Read the ${GRID_PACKAGE} wheel from this file
                                 instead of downloading it
  --help                         Print this usage and exit

The table is created, filled and indexed in one transaction: on any error, or on
Ctrl+C, nothing is left behind. A database that already has country_osm_grid is left
as it is; to load it again, DROP TABLE country_osm_grid; first. It also refuses to
load while a run is going or unfinished, since the run's resume would then be
refused; a run cannot start while it loads.

Exit codes:
  0    loaded, or --help
  1    the table already exists, a run is going or unfinished, PostGIS is
       missing, the file is not the expected wheel, or another error that needs a fix
  2    invalid flags
  3    the database or PyPI could not be reached, or PyPI answered with a
       temporary HTTP error (5xx or 429); rerun later
  130  stopped by Ctrl+C (SIGINT); nothing was loaded
  143  the same, for SIGTERM
`;

const INSERT_BATCH_SIZE = 500;

const TABLE = "public.country_osm_grid";

const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '10s'";

const RUN_LOCK_SQL = `SELECT pg_try_advisory_lock_shared(${RUN_LOCK_KEY}) AS acquired`;

const RUN_UNLOCK_SQL = `SELECT pg_advisory_unlock_shared(${RUN_LOCK_KEY})`;

export const GRID_LOAD_LOCK_KEY = 0x6f736d7467726964n;

const GRID_LOAD_LOCK_SQL = `SELECT pg_advisory_xact_lock(${GRID_LOAD_LOCK_KEY})`;

const CHECK_SQL = `SELECT (to_regclass('${TABLE}') IS NOT NULL
        OR to_regclass('country_osm_grid') IS NOT NULL) AS present,
       to_regtype('public.geometry') IS NOT NULL AS postgis,
       to_regclass('osm_transliterator_checkpoint') IS NOT NULL AS checkpoint_table`;

const CHECKPOINT_ROW_SQL = `SELECT EXISTS (SELECT 1 FROM osm_transliterator_checkpoint) AS present`;

const CREATE_SQL = `CREATE TABLE ${TABLE} (
    country_code character varying(2),
    area double precision,
    geometry public.geometry
)`;

const INSERT_SQL = `INSERT INTO ${TABLE} (country_code, area, geometry)
SELECT code, area, geometry::public.geometry
FROM unnest($1::varchar[], $2::float8[], $3::text[]) AS row (code, area, geometry)`;

const INDEX_SQL = `CREATE INDEX idx_country_osm_grid_geometry ON ${TABLE} USING gist (geometry)`;

const DUPLICATE_TABLE = "42P07";

export const ALREADY_LOADED_MESSAGE =
  "This database already has a country_osm_grid table, so nothing was loaded. To load it " +
  "again, DROP TABLE country_osm_grid; first, but never while a run (or one of its resumes) " +
  "is unfinished.";

export const RUN_GOING_MESSAGE =
  "An osm-transliterator run is working on this database, so nothing was loaded: a grid " +
  "loaded under it would stop it. Wait for the run to finish, then rerun this command.";

export const UNFINISHED_RUN_MESSAGE =
  "This database has an unfinished osm-transliterator run (a row in " +
  "osm_transliterator_checkpoint), so nothing was loaded: the run recorded that there was no " +
  "country grid, and would refuse to resume once one is loaded. Finish the run first. To " +
  "start over instead, delete that row (DELETE FROM osm_transliterator_checkpoint;) and " +
  "import features again, since names already written are never replaced.";

export const NO_POSTGIS_MESSAGE =
  "PostGIS is not enabled in this database: run CREATE EXTENSION postgis; in it first " +
  "(README, Setup step 1).";

export const parseLoadCountryGridFlags = (args: readonly string[]): ParsedLoadCountryGridArgs => {
  if (endOfFlags(args).includes("--help")) return { help: true };
  const { values, tokens } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    tokens: true,
    options: {
      "db-url": { type: "string" },
      wheel: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  rejectRepeatedFlags(tokens);
  const options: LoadCountryGridOptions = { dbUrl: requireValue("db-url", values["db-url"]) };
  if (values.wheel !== undefined) options.wheel = requireValue("wheel", values.wheel);
  return { help: false, options };
};

const insertRows = async (database: GridDatabase, rows: readonly GridRow[]): Promise<void> => {
  await database.query(INSERT_SQL, [
    rows.map(row => row.countryCode),
    rows.map(row => row.area),
    rows.map(row => row.geometry),
  ]);
};

export const lockAgainstRuns = async (database: GridDatabase): Promise<void> => {
  const { rows } = await database.query<{ acquired: boolean }>(RUN_LOCK_SQL);
  if (!rows[0].acquired) throw new Error(RUN_GOING_MESSAGE);
};

export const checkTarget = async (database: GridDatabase): Promise<void> => {
  const { rows } = await database.query<{
    present: boolean;
    postgis: boolean;
    checkpoint_table: boolean;
  }>(CHECK_SQL);
  if (rows[0].present) throw new Error(ALREADY_LOADED_MESSAGE);
  if (!rows[0].postgis) throw new Error(NO_POSTGIS_MESSAGE);
  if (!rows[0].checkpoint_table) return;
  const checkpoint = await database.query<{ present: boolean }>(CHECKPOINT_ROW_SQL);
  if (checkpoint.rows[0].present) throw new Error(UNFINISHED_RUN_MESSAGE);
};

export const loadGrid = async (
  database: GridDatabase,
  grid: CountryGrid,
  stopSignal?: AbortSignal,
): Promise<void> => {
  await database.query("BEGIN");
  try {
    await database.query(LOCK_TIMEOUT_SQL);
    await database.query(GRID_LOAD_LOCK_SQL);
    await checkTarget(database);
    await database.query(CREATE_SQL);
    for (let start = 0; start < grid.rows.length; start += INSERT_BATCH_SIZE) {
      stopSignal?.throwIfAborted();
      await insertRows(database, grid.rows.slice(start, start + INSERT_BATCH_SIZE));
    }
    stopSignal?.throwIfAborted();
    await database.query(INDEX_SQL);
    await database.query(`ANALYZE ${TABLE}`);
    stopSignal?.throwIfAborted();
    await database.query("COMMIT");
  } catch (error) {
    await database.query("ROLLBACK").catch(() => undefined);
    if ((error as { code?: unknown }).code === DUPLICATE_TABLE) {
      throw new Error(ALREADY_LOADED_MESSAGE, { cause: error });
    }
    throw error;
  }
};

export const runLoadCountryGrid = async (
  deps: LoadCountryGridDeps,
): Promise<LoadCountryGridSummary> => {
  await lockAgainstRuns(deps.database);
  try {
    await checkTarget(deps.database);
    const wheel = await deps.readWheel();
    deps.stopSignal?.throwIfAborted();
    const grid = readCountryGrid(wheel, deps.wheelSha256);
    deps.progress?.(`Loading ${grid.rows.length} rows into country_osm_grid…`);
    await loadGrid(deps.database, grid, deps.stopSignal);
    return { rows: grid.rows.length, dataDate: grid.dataDate };
  } finally {
    await deps.database.query(RUN_UNLOCK_SQL).catch(() => undefined);
  }
};

export const formatLoadCountryGridSummary = ({ rows, dataDate }: LoadCountryGridSummary): string =>
  `Loaded country_osm_grid: ${rows} rows from ${GRID_PACKAGE}, data as of ${dataDate}.\n`;

export const loadCountryGridExitCode = (error: unknown): number => {
  const status = error instanceof Error ? error.cause : undefined;
  if (status instanceof HttpStatusError && status.temporary) return EXIT_CODES.unavailable;
  return exitCodeFor(error);
};

export const LOAD_COUNTRY_GRID_UNAVAILABLE_NOTE =
  "This looks temporary: rerun the same command later. Nothing was loaded.";

const stoppingNote = (signal: StopSignal): string =>
  `Got ${signal}: stopping; nothing is loaded unless the load is already committing. ` +
  `${signal === "SIGINT" ? "Press Ctrl+C" : `Send ${signal}`} again to stop at once.\n`;

export const mainLoadCountryGrid = async (
  args: readonly string[],
  io: MainIo = processIo,
): Promise<void> => {
  let options: LoadCountryGridOptions;
  try {
    const parsed = parseLoadCountryGridFlags(args);
    if (parsed.help) {
      io.stdout(LOAD_COUNTRY_GRID_USAGE);
      io.setExitCode(EXIT_CODES.ok);
      return;
    }
    options = parsed.options;
  } catch (error) {
    io.stderr(
      `Error: ${errorMessage(error)}\n` +
        "Run osm-transliterator load-country-grid --help to see the usage.\n",
    );
    io.setExitCode(EXIT_CODES.usage);
    return;
  }
  let client: pg.Client | undefined;
  const stopping = new AbortController();
  let stopSignal: StopSignal | undefined;
  const stopListening = io.onStopSignal?.(signal => {
    stopSignal = signal;
    io.stderr(stoppingNote(signal));
    stopping.abort(new Error(`Stopped by ${signal}`));
  });
  const progress = (line: string) => io.stderr(`${line}\n`);
  try {
    client = new pg.Client({
      application_name: "osm-transliterator load-country-grid",
      ...connectionConfig(options.dbUrl),
    });
    client.on("error", () => undefined);
    await client.connect();
    const wheel = options.wheel;
    const summary = await runLoadCountryGrid({
      readWheel: () => {
        if (wheel !== undefined) return readWheelFile(wheel);
        progress(
          `Downloading ${GRID_PACKAGE} from PyPI (${Math.round(GRID_WHEEL_SIZE / 1e6)} MB)…`,
        );
        return downloadWheel(fetch, stopping.signal);
      },
      database: client,
      stopSignal: stopping.signal,
      progress,
    });
    stopListening?.();
    io.stdout(formatLoadCountryGridSummary(summary));
    io.setExitCode(EXIT_CODES.ok);
  } catch (error) {
    if (stopSignal !== undefined) {
      io.stderr(`Stopped by ${stopSignal}: nothing was loaded.\n`);
      io.setExitCode(exitCodeForSignal(stopSignal));
      return;
    }
    const exitCode = loadCountryGridExitCode(error);
    const note =
      exitCode === EXIT_CODES.unavailable ? `${LOAD_COUNTRY_GRID_UNAVAILABLE_NOTE}\n` : "";
    io.stderr(`Error: ${errorMessage(error)}\n${note}`);
    io.setExitCode(exitCode);
  } finally {
    stopListening?.();
    await client?.end().catch(() => undefined);
  }
};
