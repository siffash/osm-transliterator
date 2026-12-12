import pg from "pg";
import { parseIntoClientConfig } from "pg-connection-string";
import pgpass from "pgpass";
import type { Feature, OsmType } from "../core/gap-analyzer";
import type { Write, WriteBatch } from "../core/transliteration-engine";
import {
  createBoundaryLocator,
  locatorGeometry,
  longitudeSpan,
  type Point,
  type Located,
} from "./boundaries";

export type FeaturePosition = { osmType: OsmType; osmId: number };

export type CheckpointPosition = FeaturePosition | null;

export type FeatureRow = Feature & { lat: number | null; lon: number | null };

export type PageQueryOptions = { includePoi: boolean; after?: FeaturePosition; limit: number };

export type ReadFeaturesOptions = {
  includePoi: boolean;
  after?: FeaturePosition;
  pageSize?: number;
};

export type CountFeaturesOptions = { includePoi: boolean; signal?: AbortSignal };

export type PostgresAdapterOptions = { dbUrl: string; featuresLockTimeoutMs?: number };

export type CheckpointFlags = {
  includePoi: boolean;
  targetLangs: string[] | null;
};

export type Checkpoint = {
  position: CheckpointPosition;
  flags: CheckpointFlags;
  inputs: unknown;
  counts: unknown;
};

export type ImportInfo = {
  featuresTable?: number;
  countryGrid?: number;
  hasOsm2pgsqlProperties: boolean;
  dataDate?: string;
};

export type RunLocator = {
  invalid: string[];
  locate: (points: readonly Point[]) => Promise<Located[]>;
  close: () => Promise<void>;
};

export type ExportLock =
  { acquired: true; release: () => Promise<void> } | { acquired: false; holderPid?: number };

export type ExportSnapshot = {
  importInfo: ImportInfo;
  checkpoint?: CheckpointPosition;
  readNamedFeatures: () => AsyncGenerator<Feature>;
  close: () => Promise<void>;
};

export type RunLock =
  | {
      acquired: true;
      holdFeatures: () => Promise<void>;
      confirm: () => Promise<void>;
      release: () => Promise<void>;
    }
  | { acquired: false; holderPid?: number };

export type PostgresAdapter = {
  pool: pg.Pool;
  readFeatures: (options: ReadFeaturesOptions) => AsyncGenerator<FeatureRow>;
  countFeatures: (options: CountFeaturesOptions) => Promise<number>;
  write: Write;
  createCheckpointTable: () => Promise<void>;
  readCheckpoint: () => Promise<Checkpoint | undefined>;
  saveCheckpoint: (
    position: CheckpointPosition,
    flags: CheckpointFlags,
    inputs: unknown,
    counts: unknown,
  ) => Promise<void>;
  deleteCheckpoint: () => Promise<void>;
  readImportInfo: () => Promise<ImportInfo>;
  openLocator: () => Promise<RunLocator>;
  lockRun: () => Promise<RunLock>;
  lockExport: () => Promise<ExportLock>;
  openExportSnapshot: () => Promise<ExportSnapshot>;
  close: () => Promise<void>;
};

const DEFAULT_PAGE_SIZE = 1000;

const DEFAULT_CLASS_KEYS = [
  "place",
  "natural",
  "highway",
  "waterway",
  "historic",
  "leisure",
  "man_made",
  "aeroway",
  "railway",
];

const POI_CLASS_KEYS = ["amenity", "shop", "tourism", "office", "craft", "healthcare"];

const sqlKeyArray = (keys: string[]): string => `ARRAY[${keys.map(key => `'${key}'`).join(", ")}]`;

const NAMED_CONDITION = `(tags ? 'name' OR EXISTS (SELECT 1 FROM jsonb_object_keys(tags) AS k WHERE k LIKE 'name:%'))`;

const classCondition = (includePoi: boolean): string =>
  [
    `tags ?| ${sqlKeyArray(DEFAULT_CLASS_KEYS)}`,
    `tags->>'boundary' = 'administrative'`,
    `(osm_type = 'R' AND tags->>'type' = 'waterway')`,
    ...(includePoi ? [`tags ?| ${sqlKeyArray(POI_CLASS_KEYS)}`] : []),
  ].join("\n         OR ");

const FEATURE_GEOMETRY = locatorGeometry(
  "features.geom",
  `CASE WHEN ST_IsValid(geom)
         AND ${longitudeSpan("ST_ShiftLongitude(geom)")} <= 180
         AND ST_IsValid(ST_ShiftLongitude(geom))
        THEN ST_ShiftLongitude(geom) ELSE geom END`,
);

const CREATE_CHECKPOINT_TABLE_SQL = `CREATE TABLE IF NOT EXISTS osm_transliterator_checkpoint (
    id         smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    osm_type   char(1)     NOT NULL,
    osm_id     bigint      NOT NULL,
    flags      jsonb       NOT NULL,
    inputs     jsonb       NOT NULL,
    counts     jsonb       NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);`;

const READ_CHECKPOINT_SQL = `SELECT osm_type, osm_id, flags, inputs, counts FROM osm_transliterator_checkpoint WHERE id = 1`;

const BEFORE_FIRST_FEATURE = "B";
type StoredPosition = { osm_type: OsmType | typeof BEFORE_FIRST_FEATURE; osm_id: string };

const checkpointPosition = ({ osm_type, osm_id }: StoredPosition): CheckpointPosition =>
  osm_type === BEFORE_FIRST_FEATURE ? null : { osmType: osm_type, osmId: Number(osm_id) };

const INSERT_CHECKPOINT_SQL = `INSERT INTO osm_transliterator_checkpoint (id, osm_type, osm_id, flags, inputs, counts)
VALUES (1, $1, $2, $3::jsonb, $4::jsonb, $5::jsonb)`;

const SAVE_CHECKPOINT_SQL = `${INSERT_CHECKPOINT_SQL}
ON CONFLICT (id) DO UPDATE
  SET osm_type = EXCLUDED.osm_type,
      osm_id = EXCLUDED.osm_id,
      flags = EXCLUDED.flags,
      inputs = EXCLUDED.inputs,
      counts = EXCLUDED.counts,
      updated_at = now()`;

const DELETE_CHECKPOINT_SQL = `DELETE FROM osm_transliterator_checkpoint`;

const READ_TABLES_SQL = `SELECT to_regclass('features')::oid AS features_table,
       to_regclass('country_osm_grid')::oid AS country_grid,
       to_regclass('osm2pgsql_properties') IS NOT NULL AS has_properties`;

const READ_DATA_DATE_SQL = `SELECT value FROM osm2pgsql_properties WHERE property = 'current_timestamp'`;

export const RUN_LOCK_KEY = 0x6f736d747472616en;

const TRY_LOCK_SQL = `SELECT pg_try_advisory_lock($1::bigint) AS acquired`;

const TRY_SHARED_LOCK_SQL = `SELECT pg_try_advisory_lock_shared($1::bigint) AS acquired`;

const RELEASE_SHARED_SQL = `SELECT pg_advisory_unlock_shared(${RUN_LOCK_KEY})`;

export const EXPORT_APPLICATION = "osm-transliterator export";

const EXPORT_PAGE_SIZE = 1000;

const BEGIN_SNAPSHOT_SQL = `BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY`;

const CHECKPOINT_EXISTS_SQL = `SELECT to_regclass('osm_transliterator_checkpoint') IS NOT NULL AS present`;

const READ_CHECKPOINT_POSITION_SQL = `SELECT osm_type, osm_id FROM osm_transliterator_checkpoint ORDER BY id LIMIT 1`;

const EXPORT_TYPES = ["N", "W", "R"] as const;

export const buildNamedFeaturesCursor = (osmType: OsmType): string =>
  `DECLARE osm_transliterator_export NO SCROLL CURSOR FOR
SELECT osm_id, tags
FROM features
WHERE osm_type = '${osmType}'
  AND EXISTS (SELECT 1 FROM jsonb_object_keys(tags) AS k WHERE k LIKE 'name:%')
ORDER BY osm_id`;

const FETCH_NAMED_FEATURES_SQL = `FETCH FORWARD ${EXPORT_PAGE_SIZE} FROM osm_transliterator_export`;

const CLOSE_NAMED_FEATURES_SQL = `CLOSE osm_transliterator_export`;

const RELEASE_SQL = `ROLLBACK; SELECT pg_advisory_unlock(${RUN_LOCK_KEY})`;

export const FEATURES_LOCK_TIMEOUT_MS = 300_000;

const WRITER_LOCK_MODES = [
  "RowExclusiveLock",
  "ShareRowExclusiveLock",
  "ExclusiveLock",
  "AccessExclusiveLock",
];

const SHARE_CONFLICTING_LOCK_MODES = [...WRITER_LOCK_MODES, "ShareUpdateExclusiveLock"];

const otherSessionsOn = (modes: string[], includeAutovacuum: boolean): string =>
  `FROM pg_locks l
LEFT JOIN pg_stat_activity a ON a.pid = l.pid
WHERE l.locktype = 'relation'
  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND l.relation = to_regclass('features')
  AND l.pid <> pg_backend_pid()
  AND l.mode IN (${modes.map(mode => `'${mode}'`).join(", ")})` +
  (includeAutovacuum ? "" : `\n  AND a.backend_type IS DISTINCT FROM 'autovacuum worker'`);

const describedSessionsOn = (modes: string[], includeAutovacuum: boolean): string =>
  `SELECT l.pid, l.mode, l.granted, a.usename, a.application_name, a.backend_type,
       left(regexp_replace(a.query, '\\s+', ' ', 'g'), 200) AS query
${otherSessionsOn(modes, includeAutovacuum)}
ORDER BY l.pid, l.mode`;

const OTHER_WRITERS_SQL = describedSessionsOn(WRITER_LOCK_MODES, false);

const FEATURES_LOCKERS_SQL = describedSessionsOn(SHARE_CONFLICTING_LOCK_MODES, true);

export const WRITER_GUARD_SQLSTATE = "OT001";

export const WRITER_GUARD_SQL = `DO $guard$
BEGIN
  IF EXISTS (SELECT 1 ${otherSessionsOn(WRITER_LOCK_MODES, false)}) THEN
    RAISE EXCEPTION 'another session is waiting to write to features'
      USING ERRCODE = '${WRITER_GUARD_SQLSTATE}';
  END IF;
END
$guard$`;

export const HOLD_FEATURES_SQL = `BEGIN; LOCK TABLE features IN SHARE MODE`;

export const GUARDED_COMMIT_SQL = `${WRITER_GUARD_SQL}; COMMIT`;

const ASKED_FOR_FEATURES_SQL = `SELECT 1 FROM pg_locks
WHERE pid = $1
  AND locktype = 'relation'
  AND relation = to_regclass('features')
  AND mode = 'ShareLock'`;

const CANCEL_SQL = `SELECT pg_cancel_backend($1)`;

const SESSION_TIMEOUTS_OFF_SQL = `SELECT set_config(name, '0', false) FROM pg_settings
WHERE name IN ('idle_session_timeout', 'idle_in_transaction_session_timeout', 'transaction_timeout')`;

const BACKEND_PID_SQL = `SELECT pg_backend_pid() AS pid`;

export const LOCK_APPLICATION = "osm-transliterator run lock";

export const LOCATOR_APPLICATION = "osm-transliterator locator";

const NOT_HELD_MESSAGE =
  "features is no longer held by this run, so the run may neither read nor write it any more";

type Session = { client: pg.Client; pid: number };

type Held = { active: Session; standby: Session };

type Hold = { held?: Held };

type Settled = { done: boolean; outcome: Promise<{ error?: unknown }> };

const settle = (promise: Promise<unknown>): Settled => {
  const settled: Settled = {
    done: false,
    outcome: promise.then(
      () => ({}),
      (error: unknown) => ({ error }),
    ),
  };
  void settled.outcome.then(() => {
    settled.done = true;
  });
  return settled;
};

const codeOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

type OtherSession = {
  pid: number;
  mode: string;
  granted: boolean;
  usename: string | null;
  application_name: string | null;
  backend_type: string | null;
  query: string | null;
};

const describeSession = (session: OtherSession): string => {
  const who = [
    session.usename ? `user ${session.usename}` : "",
    session.application_name ? `application ${session.application_name}` : "",
    session.backend_type && session.backend_type !== "client backend" ? session.backend_type : "",
  ].filter(part => part !== "");
  const lock = `${session.mode}${session.granted ? "" : ", waiting"}`;
  return `pid ${session.pid} (${[...who, lock].join(", ")}): ${session.query ?? "query not visible"}`;
};

const describeSessions = (sessions: OtherSession[]): string =>
  sessions.map(session => `  ${describeSession(session)}\n`).join("");

class FeaturesHoldError extends Error {}

const otherWritersError = (sessions: OtherSession[]): Error =>
  new FeaturesHoldError(
    "Another session is writing to features, which only osm-transliterator may do while a run is unfinished:\n" +
      (describeSessions(sessions) || "  (it has finished already)\n") +
      "Stop that session or let it finish, then rerun the same command to resume.",
  );

const describeTimeout = (ms: number): string => (ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`);

const LOCK_HOLDER_SQL = `SELECT pid FROM pg_locks
WHERE locktype = 'advisory'
  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND classid = $1::bigint::oid
  AND objid = $2::bigint::oid
  AND objsubid = 1
  AND granted
LIMIT 1`;

const WRITE_SQL = `UPDATE features f SET tags = a.added || f.tags
FROM (
  SELECT g.osm_type, g.osm_id, u.tags - ARRAY(SELECT jsonb_object_keys(g.tags)) AS added
  FROM unnest($1::char(1)[], $2::bigint[], $3::jsonb[]) AS u(osm_type, id, tags)
  JOIN features g ON g.osm_type = u.osm_type AND g.osm_id = u.id
) AS a
WHERE f.osm_type = a.osm_type AND f.osm_id = a.osm_id AND a.added <> '{}'::jsonb
RETURNING ARRAY(SELECT jsonb_object_keys(a.added)) AS keys`;

export const buildWriteQuery = ({
  entries,
}: WriteBatch): { text: string; values: [string[], number[], string[]] } => ({
  text: WRITE_SQL,
  values: [
    entries.map(entry => entry.osmType),
    entries.map(entry => entry.osmId),
    entries.map(entry => JSON.stringify(entry.tags)),
  ],
});

const featureCount = (count: number): string => `${count} ${count === 1 ? "feature" : "features"}`;

const describeBatch = ({ entries }: WriteBatch): string =>
  `Writing names to ${featureCount(entries.length)}`;

const assertNoDuplicateFeatures = (batch: WriteBatch): void => {
  const seen = new Set<string>();
  for (const { osmType, osmId } of batch.entries) {
    const id = `${osmType}${osmId}`;
    if (seen.has(id)) {
      throw new Error(`${describeBatch(batch)}: the batch lists ${id} more than once`);
    }
    seen.add(id);
  }
};

const countKeys = (rows: { keys: string[] }[]): Record<string, number> => {
  const counts = new Map<string, number>();
  for (const { keys } of rows) for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return Object.fromEntries(counts);
};

const canonicalFlags = ({ includePoi, targetLangs }: CheckpointFlags): CheckpointFlags => ({
  includePoi,
  targetLangs: targetLangs ?? null,
});

const scopeConditions = (includePoi: boolean): string[] => [
  NAMED_CONDITION,
  `(${classCondition(includePoi)})`,
];

export const buildCountQuery = (includePoi: boolean): string =>
  `SELECT count(*) AS count
FROM features
WHERE ${scopeConditions(includePoi).join("\n  AND ")}`;

export const buildPageQuery = (
  { includePoi, after, limit }: PageQueryOptions,
  { deferWideGeometry = false } = {},
): { text: string; values: (string | number)[] } => {
  const conditions = scopeConditions(includePoi);
  const values: (string | number)[] = [];
  if (after) {
    conditions.unshift(`(osm_type, osm_id) > ($1, $2)`);
    values.push(after.osmType, after.osmId);
  }
  values.push(limit);
  const text = `SELECT osm_type, osm_id, tags, deferred, ST_Y(point) AS lat,
       CASE WHEN ST_X(point) > 180 THEN ST_X(point) - 360 ELSE ST_X(point) END AS lon
FROM (
  SELECT osm_type, osm_id, tags, ${deferWideGeometry ? "features.geom" : FEATURE_GEOMETRY} AS geom,
         ${deferWideGeometry ? `${longitudeSpan("features.geom")} > 180` : "false"} AS deferred
  FROM features
  WHERE ${conditions.join("\n    AND ")}
  ORDER BY osm_type, osm_id
  LIMIT $${values.length}
) AS page
CROSS JOIN LATERAL (
  SELECT CASE WHEN NOT deferred AND ST_IsValid(page.geom) THEN ST_PointOnSurface(page.geom) END AS point
  OFFSET 0
) AS surface
ORDER BY osm_type, osm_id`;
  return { text, values };
};

type PageRow = {
  osm_type: OsmType;
  osm_id: string;
  tags: Record<string, string>;
  deferred: boolean | null;
  lat: number | null;
  lon: number | null;
};

const toFeatureRow = (row: PageRow): FeatureRow => ({
  osmType: row.osm_type,
  osmId: Number(row.osm_id),
  tags: row.tags,
  lat: row.lat,
  lon: row.lon,
});

export const NO_PASSWORD_MESSAGE =
  "The database asks for a password, and none was given: set PGPASSWORD, or add a line " +
  'for this connection to ~/.pgpass (README, "Database password").';

type PasswordLookup = { host?: string; port?: number; database?: string; user?: string };

const passwordFromFile = async (lookup?: PasswordLookup): Promise<string> => {
  const password = await new Promise<string | undefined>(resolve => pgpass(lookup ?? {}, resolve));
  if (password === undefined) throw new Error(NO_PASSWORD_MESSAGE);
  return password;
};

export const NUL_IN_CONNECTION_MESSAGE =
  "The connection string has a NUL character (%00) in it, which PostgreSQL cannot take.";

export const connectionConfig = (
  dbUrl: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): pg.ClientConfig => {
  const config = parseIntoClientConfig(dbUrl);
  if (Object.values(config).some(value => typeof value === "string" && value.includes("\0"))) {
    throw new Error(NUL_IN_CONNECTION_MESSAGE);
  }
  return config.password || env.PGPASSWORD ? config : { ...config, password: passwordFromFile };
};

export const createPostgresAdapter = ({
  dbUrl,
  featuresLockTimeoutMs = FEATURES_LOCK_TIMEOUT_MS,
}: PostgresAdapterOptions): PostgresAdapter => {
  const connection = connectionConfig(dbUrl);
  const pool = new pg.Pool({
    ...connection,
    onConnect: async client => {
      await client.query(`SET lock_timeout = ${featuresLockTimeoutMs}`);
    },
  });
  const lockClients = new Set<pg.Client>();
  let hold: Hold | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const serially = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task);
    queue = result.catch(() => undefined);
    return result;
  };

  const heldBy = (current: Hold): Held => {
    if (current.held === undefined) throw new Error(NOT_HELD_MESSAGE);
    return current.held;
  };

  const queryFeatures = <R extends pg.QueryResultRow>(
    query: pg.QueryConfig,
  ): Promise<pg.QueryResult<R>> => {
    const current = hold;
    if (current === undefined) return pool.query<R>(query);
    return serially(() => heldBy(current).active.client.query<R>(query));
  };

  const otherSessions = async (client: pg.Client, sql: string): Promise<OtherSession[]> =>
    (await client.query<OtherSession>(sql)).rows;

  const openSession = async (client: pg.Client): Promise<Session> => {
    await client.connect();
    await client.query(SESSION_TIMEOUTS_OFF_SQL);
    const { rows } = await client.query<{ pid: number }>(BACKEND_PID_SQL);
    return { client, pid: rows[0].pid };
  };

  const newClient = (applicationName = LOCK_APPLICATION): pg.Client => {
    const client = new pg.Client({ application_name: applicationName, ...connection });
    client.on("error", () => undefined);
    lockClients.add(client);
    return client;
  };

  const endClient = async (client: pg.Client): Promise<void> => {
    if (!lockClients.delete(client)) return;
    await client.end();
  };

  const lockTimeoutError = async (session: Session, error: unknown): Promise<Error> => {
    await session.client.query("ROLLBACK");
    const sessions = await otherSessions(session.client, FEATURES_LOCKERS_SQL);
    return new FeaturesHoldError(
      `Could not lock features within ${describeTimeout(featuresLockTimeoutMs)}; it is locked by:\n` +
        (describeSessions(sessions) || "  (no session holds it any more)\n") +
        "Rerun the same command later; it resumes.",
      { cause: error },
    );
  };

  const waitUntilAsked = async (active: Session, standby: Session, asked: Settled) => {
    const deadline = Date.now() + featuresLockTimeoutMs;
    while (!asked.done) {
      const { rows } = await active.client.query(ASKED_FOR_FEATURES_SQL, [standby.pid]);
      if (rows.length > 0) return;
      if (Date.now() > deadline) {
        throw new Error(
          `The run's second connection (pid ${standby.pid}) did not ask for features within ${describeTimeout(featuresLockTimeoutMs)}`,
        );
      }
      await new Promise(resolve => setTimeout(resolve, 1));
    }
  };

  const stopAsking = async (standby: Session, asked: Settled): Promise<void> => {
    if (!asked.done) await pool.query(CANCEL_SQL, [standby.pid]).catch(() => undefined);
    await asked.outcome;
  };

  const handOver = async ({ active, standby }: Held): Promise<Held> => {
    const writers = await otherSessions(active.client, OTHER_WRITERS_SQL);
    if (writers.length > 0) throw otherWritersError(writers);
    const asked = settle(standby.client.query(HOLD_FEATURES_SQL));
    try {
      await waitUntilAsked(active, standby, asked);
      if (asked.done) {
        const { error } = await asked.outcome;
        if (error !== undefined) throw error;
      }
      await active.client.query(GUARDED_COMMIT_SQL);
    } catch (error) {
      await stopAsking(standby, asked);
      if (codeOf(error) !== WRITER_GUARD_SQLSTATE) throw error;
      await active.client.query("ROLLBACK");
      throw otherWritersError(await otherSessions(active.client, OTHER_WRITERS_SQL));
    }
    const { error } = await asked.outcome;
    if (error === undefined) return { active: standby, standby: active };
    if (codeOf(error) === "55P03") throw await lockTimeoutError(standby, error);
    throw error;
  };

  const readPage = async (options: PageQueryOptions): Promise<FeatureRow[]> => {
    const page = await queryFeatures<PageRow>(buildPageQuery(options, { deferWideGeometry: true }));
    const resolved = page.rows.some(row => row.deferred)
      ? await queryFeatures<PageRow>(buildPageQuery(options))
      : page;
    return resolved.rows.map(toFeatureRow);
  };

  async function* readFeatures({
    includePoi,
    after,
    pageSize = DEFAULT_PAGE_SIZE,
  }: ReadFeaturesOptions): AsyncGenerator<FeatureRow> {
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new RangeError(`Page size must be a positive integer, got ${pageSize}`);
    }
    let position = after;
    for (;;) {
      const rows = await readPage({ includePoi, after: position, limit: pageSize });
      yield* rows;
      if (rows.length < pageSize) return;
      const last = rows[rows.length - 1];
      position = { osmType: last.osmType, osmId: last.osmId };
    }
  }

  const countFeatures = async ({ includePoi, signal }: CountFeaturesOptions): Promise<number> => {
    signal?.throwIfAborted();
    const client = await pool.connect();
    let cancelled = false;
    let pid: number | undefined;
    const cancel = () => {
      cancelled = true;
      if (pid !== undefined) void pool.query(CANCEL_SQL, [pid]).catch(() => undefined);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      pid = (await client.query<{ pid: number }>(BACKEND_PID_SQL)).rows[0].pid;
      if (signal?.aborted) throw signal.reason;
      const { rows } = await client.query<{ count: string }>(buildCountQuery(includePoi));
      return Number(rows[0].count);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
      client.release(cancelled);
    }
  };

  const writeError = (batch: WriteBatch, error: unknown): Error => {
    if (error instanceof FeaturesHoldError) return error;
    const message = error instanceof Error ? error.message : String(error);
    return new Error(`${describeBatch(batch)}: ${message}`, { cause: error });
  };

  const runWrite = async (
    client: pg.Client | pg.Pool,
    batch: WriteBatch,
  ): Promise<Record<string, number>> => {
    try {
      const { rows } = await client.query<{ keys: string[] }>(buildWriteQuery(batch));
      return countKeys(rows);
    } catch (error) {
      throw writeError(batch, error);
    }
  };

  const write = async (batch: WriteBatch): Promise<Record<string, number>> => {
    assertNoDuplicateFeatures(batch);
    const current = hold;
    if (current === undefined) return runWrite(pool, batch);
    return serially(async () => {
      const held = heldBy(current);
      try {
        const counts = await runWrite(held.active.client, batch);
        current.held = await handOver(held).catch((error: unknown) => {
          throw writeError(batch, error);
        });
        return counts;
      } catch (error) {
        current.held = undefined;
        throw error;
      }
    });
  };

  const createCheckpointTable = async (): Promise<void> => {
    await pool.query(CREATE_CHECKPOINT_TABLE_SQL);
  };

  const readCheckpoint = async (): Promise<Checkpoint | undefined> => {
    const { rows } = await pool.query<StoredPosition & Omit<Checkpoint, "position">>(
      READ_CHECKPOINT_SQL,
    );
    if (rows.length === 0) return undefined;
    const { flags, inputs, counts } = rows[0];
    return { position: checkpointPosition(rows[0]), flags, inputs, counts };
  };

  const saveCheckpoint = async (
    position: CheckpointPosition,
    flags: CheckpointFlags,
    inputs: unknown,
    counts: unknown,
  ): Promise<void> => {
    await pool.query(position === null ? INSERT_CHECKPOINT_SQL : SAVE_CHECKPOINT_SQL, [
      position?.osmType ?? BEFORE_FIRST_FEATURE,
      position?.osmId ?? 0,
      JSON.stringify(canonicalFlags(flags)),
      JSON.stringify(inputs),
      JSON.stringify(counts),
    ]);
  };

  const deleteCheckpoint = async (): Promise<void> => {
    await pool.query(DELETE_CHECKPOINT_SQL);
  };

  const readImportInfoWith = async (client: pg.Client | pg.Pool): Promise<ImportInfo> => {
    const { rows } = await client.query<{
      features_table: string | null;
      country_grid: string | null;
      has_properties: boolean;
    }>(READ_TABLES_SQL);
    const { features_table, country_grid, has_properties } = rows[0];
    const info: ImportInfo = { hasOsm2pgsqlProperties: has_properties };
    if (features_table !== null) info.featuresTable = Number(features_table);
    if (country_grid !== null) info.countryGrid = Number(country_grid);
    if (has_properties) {
      const dates = await client.query<{ value: string | null }>(READ_DATA_DATE_SQL);
      const value = dates.rows[0]?.value;
      if (typeof value === "string") info.dataDate = value;
    }
    return info;
  };

  const readImportInfo = (): Promise<ImportInfo> => readImportInfoWith(pool);

  const locatorError = async (client: pg.Client, error: unknown): Promise<Error> => {
    if (codeOf(error) === "55P03") {
      const sessions = await otherSessions(client, FEATURES_LOCKERS_SQL).catch(() => []);
      return new FeaturesHoldError(
        `Could not read features within ${describeTimeout(featuresLockTimeoutMs)} to find the boundaries; it is locked by:\n` +
          (describeSessions(sessions) || "  (no session holds it any more)\n") +
          "Rerun the same command later; it resumes.",
        { cause: error },
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return new Error(`Building the boundary index: ${message}`, { cause: error });
  };

  const openLocator = async (): Promise<RunLocator> => {
    const client = newClient(LOCATOR_APPLICATION);
    try {
      await openSession(client);
      await client.query(`SET lock_timeout = ${featuresLockTimeoutMs}`);
      const locator = createBoundaryLocator(client);
      const { invalid } = await locator.prepare().catch(async (error: unknown) => {
        throw await locatorError(client, error);
      });
      return { invalid, locate: locator.locate, close: () => endClient(client) };
    } catch (error) {
      await endClient(client).catch(() => undefined);
      throw error;
    }
  };

  const findLockHolder = async (client: pg.Client): Promise<number | undefined> => {
    const holder = await client.query<{ pid: number }>(LOCK_HOLDER_SQL, [
      String(RUN_LOCK_KEY >> 32n),
      String(RUN_LOCK_KEY & 0xffffffffn),
    ]);
    return holder.rows[0]?.pid;
  };

  const lockRun = async (): Promise<RunLock> => {
    const client = newClient();
    let session: Session;
    try {
      session = await openSession(client);
      const { rows } = await client.query<{ acquired: boolean }>(TRY_LOCK_SQL, [
        String(RUN_LOCK_KEY),
      ]);
      if (!rows[0].acquired) {
        const holderPid = await findLockHolder(client);
        await endClient(client);
        return holderPid === undefined ? { acquired: false } : { acquired: false, holderPid };
      }
    } catch (error) {
      await endClient(client).catch(() => undefined);
      throw error;
    }
    let second: pg.Client | undefined;
    let ownHold: Hold | undefined;
    const confirm = async (): Promise<void> => {
      try {
        await client.query("SELECT 1");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Lost the database connection that holds the run lock: ${message}`, {
          cause: error,
        });
      }
    };
    const holdFeatures = async (): Promise<void> => {
      const writers = await otherSessions(client, OTHER_WRITERS_SQL);
      if (writers.length > 0) throw otherWritersError(writers);
      second = newClient();
      const standby = await openSession(second);
      const setLockTimeout = `SET lock_timeout = ${featuresLockTimeoutMs}`;
      await client.query(setLockTimeout);
      await second.query(setLockTimeout);
      try {
        await client.query(HOLD_FEATURES_SQL);
      } catch (error) {
        if (codeOf(error) === "55P03") throw await lockTimeoutError(session, error);
        throw error;
      }
      ownHold = { held: { active: session, standby } };
      hold = ownHold;
    };
    const release = async (): Promise<void> => {
      if (!lockClients.has(client)) return;
      const releasing = ownHold;
      if (releasing !== undefined) {
        await serially(async () => {
          releasing.held = undefined;
        });
      }
      if (second !== undefined) {
        await second.query("ROLLBACK").catch(() => undefined);
        await endClient(second).catch(() => undefined);
      }
      await client.query(RELEASE_SQL).catch(() => undefined);
      await endClient(client);
    };
    return { acquired: true, holdFeatures, confirm, release };
  };

  const lockExport = async (): Promise<ExportLock> => {
    const client = newClient(EXPORT_APPLICATION);
    try {
      await openSession(client);
      const { rows } = await client.query<{ acquired: boolean }>(TRY_SHARED_LOCK_SQL, [
        String(RUN_LOCK_KEY),
      ]);
      if (!rows[0].acquired) {
        const holderPid = await findLockHolder(client);
        await endClient(client);
        return holderPid === undefined ? { acquired: false } : { acquired: false, holderPid };
      }
    } catch (error) {
      await endClient(client).catch(() => undefined);
      throw error;
    }
    const release = async (): Promise<void> => {
      if (!lockClients.has(client)) return;
      await client.query(RELEASE_SHARED_SQL).catch(() => undefined);
      await endClient(client);
    };
    return { acquired: true, release };
  };

  const openExportSnapshot = async (): Promise<ExportSnapshot> => {
    const client = newClient(EXPORT_APPLICATION);
    try {
      await openSession(client);
      await client.query(BEGIN_SNAPSHOT_SQL);
      const importInfo = await readImportInfoWith(client);
      const snapshot: ExportSnapshot = {
        importInfo,
        readNamedFeatures: async function* () {
          for (const osmType of EXPORT_TYPES) {
            await client.query(buildNamedFeaturesCursor(osmType));
            for (;;) {
              const { rows } = await client.query<{
                osm_id: string;
                tags: Record<string, string>;
              }>(FETCH_NAMED_FEATURES_SQL);
              for (const row of rows) yield { osmType, osmId: Number(row.osm_id), tags: row.tags };
              if (rows.length < EXPORT_PAGE_SIZE) break;
            }
            await client.query(CLOSE_NAMED_FEATURES_SQL);
          }
        },
        close: async () => {
          if (!lockClients.has(client)) return;
          await client.query("ROLLBACK").catch(() => undefined);
          await endClient(client);
        },
      };
      const { rows } = await client.query<{ present: boolean }>(CHECKPOINT_EXISTS_SQL);
      if (rows[0].present) {
        const saved = await client.query<StoredPosition>(READ_CHECKPOINT_POSITION_SQL);
        const row = saved.rows[0];
        if (row !== undefined) {
          snapshot.checkpoint = checkpointPosition(row);
        }
      }
      return snapshot;
    } catch (error) {
      await endClient(client).catch(() => undefined);
      throw error;
    }
  };

  const close = async (): Promise<void> => {
    if (hold !== undefined) hold.held = undefined;
    for (const client of [...lockClients]) {
      lockClients.delete(client);
      await client.end().catch(() => undefined);
    }
    await pool.end();
  };

  return {
    pool,
    readFeatures,
    countFeatures,
    write,
    createCheckpointTable,
    readCheckpoint,
    saveCheckpoint,
    deleteCheckpoint,
    readImportInfo,
    openLocator,
    lockRun,
    lockExport,
    openExportSnapshot,
    close,
  };
};
