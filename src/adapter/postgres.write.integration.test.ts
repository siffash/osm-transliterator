import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OsmType } from "../core/gap-analyzer";
import type { WriteBatch, WriteEntry } from "../core/transliteration-engine";
import {
  buildWriteQuery,
  type CheckpointFlags,
  createPostgresAdapter,
  type PostgresAdapter,
} from "./postgres";

const SETUP_SQL = readFileSync(
  fileURLToPath(new URL("../../test/setup.sql", import.meta.url)),
  "utf8",
);

const runId = `${process.pid}_${Date.now()}`;
const createdDbs: string[] = [];
const clients: pg.Client[] = [];
const adapters: PostgresAdapter[] = [];

let admin: pg.Client;

type TestDatabase = { client: pg.Client; adapter: PostgresAdapter; name: string };

async function createTestDatabase(suffix: string): Promise<TestDatabase> {
  const name = `osmt_pg_write_${suffix}_${runId}`;
  await admin.query(`CREATE DATABASE ${name}`);
  createdDbs.push(name);
  const client = new pg.Client({ database: name });
  await client.connect();
  clients.push(client);
  await client.query(SETUP_SQL);
  const adapter = createPostgresAdapter({ dbUrl: `postgresql://localhost/${name}` });
  adapters.push(adapter);
  return { client, adapter, name };
}

type Row = { osmType: OsmType; osmId: number; tags: Record<string, string>; wkt: string };

type StoredRow = { osmType: OsmType; osmId: number; tags: Record<string, string>; wkt: string };

const row = (osmType: OsmType, osmId: number, tags: Record<string, string>): Row => ({
  osmType,
  osmId,
  tags,
  wkt: `POINT(${osmId % 180} ${osmId % 90})`,
});

async function insertRows(client: pg.Client, rows: Row[]): Promise<void> {
  for (const { osmType, osmId, tags, wkt } of rows) {
    await client.query(
      `INSERT INTO features (osm_type, osm_id, tags, geom)
       VALUES ($1, $2, $3, ST_GeomFromText($4, 4326))`,
      [osmType, osmId, tags, wkt],
    );
  }
}

async function readRows(client: pg.Client): Promise<StoredRow[]> {
  const { rows } = await client.query<{
    osm_type: OsmType;
    osm_id: string;
    tags: Record<string, string>;
    wkt: string;
  }>(
    `SELECT osm_type, osm_id, tags, ST_AsText(geom) AS wkt FROM features ORDER BY osm_type, osm_id`,
  );
  return rows.map(({ osm_type, osm_id, tags, wkt }) => ({
    osmType: osm_type,
    osmId: Number(osm_id),
    tags,
    wkt,
  }));
}

async function tagsOf(client: pg.Client, osmType: OsmType, osmId: number) {
  const rows = await readRows(client);
  return rows.find(stored => stored.osmType === osmType && stored.osmId === osmId)?.tags;
}

const entry = (osmType: OsmType, osmId: number, value: string): WriteEntry => ({
  osmType,
  osmId,
  value,
});

const ROWS: Row[] = [
  row("N", 1, { name: "Montréal", place: "city" }),
  row("N", 2, { name: "Québec", place: "city", "name:fr": "Québec" }),
  row("N", 3, { name: "Laval", place: "city", "name:de": "" }),
  row("W", 1, { name: "Rue Sainte-Catherine", highway: "primary" }),
  row("W", 12345678901, { name: "Autoroute", highway: "motorway" }),
  row("R", 1, { name: "Fleuve Saint-Laurent", type: "waterway", "name:sr": "Река" }),
];

const withTag = (rows: Row[], targets: WriteEntry[], key: string): StoredRow[] =>
  rows.map(({ osmType, osmId, tags, wkt }) => {
    const target = targets.find(t => t.osmType === osmType && t.osmId === osmId);
    return { osmType, osmId, tags: target ? { ...tags, [key]: target.value } : tags, wkt };
  });

const sorted = (rows: StoredRow[]): StoredRow[] =>
  [...rows].sort((a, b) =>
    a.osmType === b.osmType ? a.osmId - b.osmId : a.osmType < b.osmType ? -1 : 1,
  );

beforeAll(async () => {
  admin = new pg.Client({ database: "postgres" });
  await admin.connect();
}, 60_000);

afterAll(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => undefined);
  for (const client of clients) await client.end().catch(() => undefined);
  for (const name of createdDbs) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin?.end();
}, 60_000);

describe("adapter/postgres write", () => {
  let db: TestDatabase;
  let original: StoredRow[];

  beforeAll(async () => {
    db = await createTestDatabase("main");
  }, 60_000);

  beforeEach(async () => {
    await db.client.query("TRUNCATE features");
    await insertRows(db.client, ROWS);
    original = await readRows(db.client);
  });

  it("sets name:<lang> on each target and changes nothing else", async () => {
    const entries = [
      entry("N", 1, "Монреаль"),
      entry("W", 1, "Улица Сент-Катрин"),
      entry("W", 12345678901, "Автотрасса"),
    ];
    const count = await db.adapter.write({ key: "name:ru", guarded: true, entries });
    expect(count).toBe(3);
    expect(await readRows(db.client)).toStrictEqual(sorted(withTag(ROWS, entries, "name:ru")));
  });

  it("writes exactly the key it is given, name:<lang>:x-translit included", async () => {
    const entries = [entry("N", 1, "Монреаль"), entry("R", 1, "Fleuve")];
    const count = await db.adapter.write({ key: "name:ru:x-translit", guarded: true, entries });
    expect(count).toBe(2);
    const after = await readRows(db.client);
    expect(after).toStrictEqual(sorted(withTag(ROWS, entries, "name:ru:x-translit")));
    expect(after.some(stored => "name:ru" in stored.tags)).toBe(false);
  });

  it("returns the number of rows changed, not the batch size", async () => {
    const count = await db.adapter.write({
      key: "name:fr",
      guarded: true,
      entries: [entry("N", 1, "Montréal"), entry("N", 2, "Ville de Québec"), entry("W", 1, "Rue")],
    });
    expect(count).toBe(2);
  });

  it("leaves a row that already has the key untouched and writes the rest of the batch", async () => {
    await db.adapter.write({
      key: "name:fr",
      guarded: true,
      entries: [entry("N", 1, "Montréal"), entry("N", 2, "Ville de Québec"), entry("W", 1, "Rue")],
    });
    expect(await tagsOf(db.client, "N", 2)).toStrictEqual(ROWS[1].tags);
    expect((await tagsOf(db.client, "N", 1))?.["name:fr"]).toBe("Montréal");
    expect((await tagsOf(db.client, "W", 1))?.["name:fr"]).toBe("Rue");
  });

  it("changes no row when a guarded key exists with a blank value", async () => {
    const count = await db.adapter.write({
      key: "name:de",
      guarded: true,
      entries: [entry("N", 3, "Laval")],
    });
    expect(count).toBe(0);
    expect(await readRows(db.client)).toStrictEqual(original);
  });

  it("replaces an existing value when unguarded", async () => {
    const count = await db.adapter.write({
      key: "name:sr",
      guarded: false,
      entries: [entry("R", 1, "Reka"), entry("N", 1, "Montreal")],
    });
    expect(count).toBe(2);
    expect((await tagsOf(db.client, "R", 1))?.["name:sr"]).toBe("Reka");
    expect((await tagsOf(db.client, "N", 1))?.["name:sr"]).toBe("Montreal");
  });

  it("replaces an existing blank value when unguarded", async () => {
    const count = await db.adapter.write({
      key: "name:de",
      guarded: false,
      entries: [entry("N", 3, "Laval")],
    });
    expect(count).toBe(1);
    expect(await tagsOf(db.client, "N", 3)).toStrictEqual({ ...ROWS[2].tags, "name:de": "Laval" });
  });

  it("rejects a batch that lists the same feature twice and writes nothing", async () => {
    const batch: WriteBatch = {
      key: "name:ru",
      guarded: true,
      entries: [entry("N", 1, "Монреаль"), entry("W", 1, "Улица"), entry("N", 1, "Другое")],
    };
    await expect(db.adapter.write(batch)).rejects.toThrow(/^name:ru \(3 entries\): .*N1/);
    await expect(db.adapter.write({ ...batch, guarded: false })).rejects.toThrow(/N1/);
    expect(await readRows(db.client)).toStrictEqual(original);
  });

  it("treats the same ID under different types as different features", async () => {
    const count = await db.adapter.write({
      key: "name:ru",
      guarded: true,
      entries: [entry("N", 1, "Узел"), entry("W", 1, "Путь"), entry("R", 1, "Отношение")],
    });
    expect(count).toBe(3);
  });

  it("puts the key and the entry count in front of a database error and writes nothing", async () => {
    const write = db.adapter.write({
      key: "name:ru",
      guarded: true,
      entries: [entry("N", 1, "Монреаль"), entry("W", 1, "Bad\u0000value")],
    });
    await expect(write).rejects.toThrow(/^name:ru \(2 entries\): \S/);
    expect(await readRows(db.client)).toStrictEqual(original);

    const single = db.adapter.write({
      key: "name:ru",
      guarded: false,
      entries: [entry("W", 1, "\u0000")],
    });
    await expect(single).rejects.toThrow(/^name:ru \(1 entry\): \S/);
    expect(await readRows(db.client)).toStrictEqual(original);
  });

  it("keeps the database error as the cause", async () => {
    const error = await db.adapter
      .write({ key: "name:ru", guarded: true, entries: [entry("W", 1, "\u0000")] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const { cause, message } = error as Error;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error & { code?: string }).code).toBe("22021");
    expect(message).toBe(`name:ru (1 entry): ${(cause as Error).message}`);
  });

  it("does nothing for an empty batch", async () => {
    expect(await db.adapter.write({ key: "name:ru", guarded: true, entries: [] })).toBe(0);
    expect(await readRows(db.client)).toStrictEqual(original);
  });
});

describe("adapter/postgres write statement plan", () => {
  type PlanNode = {
    "Node Type": string;
    "Relation Name"?: string;
    "Index Cond"?: string;
    Plans?: PlanNode[];
  };

  const findFeaturesScan = (plan: PlanNode): PlanNode | undefined => {
    if (plan["Relation Name"] === "features" && plan["Node Type"] !== "ModifyTable") return plan;
    for (const child of plan.Plans ?? []) {
      const found = findFeaturesScan(child);
      if (found) return found;
    }
    return undefined;
  };

  let db: TestDatabase;

  const explain = async (text: string, values: unknown[]): Promise<PlanNode> => {
    const { rows } = await db.adapter.pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>({
      text: `EXPLAIN (FORMAT JSON) ${text}`,
      values,
    });
    const scan = findFeaturesScan(rows[0]["QUERY PLAN"][0].Plan);
    if (!scan) throw new Error("No scan of features in the plan");
    return scan;
  };

  const batch: WriteBatch = {
    key: "name:ru",
    guarded: true,
    entries: [entry("N", 3, "Один"), entry("R", 4, "Два"), entry("W", 5, "Три")],
  };

  beforeAll(async () => {
    db = await createTestDatabase("plan");
    await db.client.query(
      `INSERT INTO features (osm_type, osm_id, tags, geom)
       SELECT (ARRAY['N', 'R', 'W'])[1 + i % 3], i,
              jsonb_build_object('name', 'Feature ' || i, 'place', 'village'),
              ST_SetSRID(ST_MakePoint(i % 360 - 180, (i % 170) - 85), 4326)
         FROM generate_series(1, 10000) AS i`,
    );
    await db.client.query("ANALYZE features");
  }, 60_000);

  it.each([true, false])(
    "joins through an Index Scan on (osm_type, osm_id) (guarded: %s)",
    async guarded => {
      const { text, values } = buildWriteQuery({ ...batch, guarded });
      const scan = await explain(text, values);
      expect(scan["Node Type"]).toBe("Index Scan");
      expect(scan["Index Cond"]).toMatch(/osm_type/);
      expect(scan["Index Cond"]).toMatch(/osm_id/);
    },
  );

  it("loses osm_type from the Index Cond when the types are cast to text[]", async () => {
    const { text, values } = buildWriteQuery(batch);
    const textCast = text.replace("$1::char(1)[]", "$1::text[]");
    expect(textCast).not.toBe(text);
    const scan = await explain(textCast, values);
    expect(scan["Index Cond"] ?? "").not.toMatch(/osm_type/);
  });
});

describe("adapter/postgres checkpoint", () => {
  let db: TestDatabase;

  const flags = { includePoi: true, prefixed: false, targetLangs: ["de", "fr"] };
  const inputs = {
    dataDate: "2026-12-04T21:19:52Z",
    featuresTable: 16384,
    packages: ["osm-transliterator@1.0.0", "transliterate-any-to-any@1.4.61"],
  };
  const counts = {
    processed: 2,
    totals: { de: 1 },
    skips: { wholeFeature: 1, validation: 0, emptyResult: 0, transliterationError: 0 },
    transliterationErrorsByPair: {},
    ignoredEntries: { country: 2 },
  };

  const rowCount = async (): Promise<number> => {
    const { rows } = await db.client.query<{ count: string }>(
      `SELECT count(*) FROM osm_transliterator_checkpoint`,
    );
    return Number(rows[0].count);
  };

  let tableAfterSetup: string | null;

  beforeAll(async () => {
    db = await createTestDatabase("checkpoint");
    const { rows } = await db.client.query<{ table: string | null }>(
      `SELECT to_regclass('osm_transliterator_checkpoint')::text AS table`,
    );
    tableAfterSetup = rows[0].table;
  }, 60_000);

  beforeEach(async () => {
    await db.client.query("DROP TABLE IF EXISTS osm_transliterator_checkpoint");
  });

  it("is not created by test/setup.sql", () => {
    expect(tableAfterSetup).toBeNull();
  });

  it("can be created twice, with exactly the statement's columns", async () => {
    await db.adapter.createCheckpointTable();
    await db.adapter.createCheckpointTable();
    const { rows } = await db.client.query(
      `SELECT column_name, data_type, character_maximum_length, is_nullable
         FROM information_schema.columns
        WHERE table_name = 'osm_transliterator_checkpoint'
        ORDER BY ordinal_position`,
    );
    expect(rows).toStrictEqual([
      {
        column_name: "id",
        data_type: "smallint",
        character_maximum_length: null,
        is_nullable: "NO",
      },
      {
        column_name: "osm_type",
        data_type: "character",
        character_maximum_length: 1,
        is_nullable: "NO",
      },
      {
        column_name: "osm_id",
        data_type: "bigint",
        character_maximum_length: null,
        is_nullable: "NO",
      },
      {
        column_name: "flags",
        data_type: "jsonb",
        character_maximum_length: null,
        is_nullable: "NO",
      },
      {
        column_name: "inputs",
        data_type: "jsonb",
        character_maximum_length: null,
        is_nullable: "YES",
      },
      {
        column_name: "counts",
        data_type: "jsonb",
        character_maximum_length: null,
        is_nullable: "YES",
      },
      {
        column_name: "updated_at",
        data_type: "timestamp with time zone",
        character_maximum_length: null,
        is_nullable: "NO",
      },
    ]);
  });

  it("reads nothing from an empty table", async () => {
    await db.adapter.createCheckpointTable();
    expect(await db.adapter.readCheckpoint()).toBeUndefined();
  });

  it("adds the inputs and counts columns to a table made by an earlier version, which read as null", async () => {
    await db.client.query(
      `CREATE TABLE osm_transliterator_checkpoint (
         id         smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
         osm_type   char(1)     NOT NULL,
         osm_id     bigint      NOT NULL,
         flags      jsonb       NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       );
       INSERT INTO osm_transliterator_checkpoint (osm_type, osm_id, flags)
       VALUES ('N', 3, '{"includePoi": true, "prefixed": false, "targetLangs": ["de", "fr"]}')`,
    );
    await db.adapter.createCheckpointTable();
    expect(await db.adapter.readCheckpoint()).toStrictEqual({
      position: { osmType: "N", osmId: 3 },
      flags,
      inputs: null,
      counts: null,
    });
  });

  it("adds the counts column to a table that has only the inputs column", async () => {
    await db.client.query(
      `CREATE TABLE osm_transliterator_checkpoint (
         id         smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
         osm_type   char(1)     NOT NULL,
         osm_id     bigint      NOT NULL,
         flags      jsonb       NOT NULL,
         inputs     jsonb,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    await db.adapter.createCheckpointTable();
    await db.adapter.saveCheckpoint({ osmType: "N", osmId: 3 }, flags, inputs, counts);
    expect((await db.adapter.readCheckpoint())?.counts).toStrictEqual(counts);
  });

  it("leaves a table that already has the inputs and counts columns alone: no ALTER, so no owner's rights or lock needed", async () => {
    await db.adapter.createCheckpointTable();
    const reader = new pg.Client({ database: db.name });
    await reader.connect();
    try {
      await reader.query(`BEGIN; LOCK TABLE osm_transliterator_checkpoint IN ACCESS SHARE MODE`);
      const outcome = await Promise.race([
        db.adapter.createCheckpointTable().then(() => "done"),
        new Promise(resolve => setTimeout(() => resolve("blocked"), 2000)),
      ]);
      expect(outcome).toBe("done");
    } finally {
      await reader.query("ROLLBACK");
      await reader.end();
    }
  });

  it("round-trips the position, the flags, the inputs and the counts", async () => {
    await db.adapter.createCheckpointTable();
    await db.adapter.saveCheckpoint({ osmType: "W", osmId: 12345678901 }, flags, inputs, counts);
    const checkpoint = await db.adapter.readCheckpoint();
    expect(checkpoint).toStrictEqual({
      position: { osmType: "W", osmId: 12345678901 },
      flags,
      inputs,
      counts,
    });
    expect(typeof checkpoint?.position.osmId).toBe("number");
  });

  it("stores a null targetLangs as null", async () => {
    await db.adapter.createCheckpointTable();
    const allLanguages = { includePoi: false, prefixed: true, targetLangs: null };
    await db.adapter.saveCheckpoint({ osmType: "N", osmId: 1 }, allLanguages, inputs, counts);
    expect((await db.adapter.readCheckpoint())?.flags).toStrictEqual(allLanguages);
  });

  it("stores a missing targetLangs as null", async () => {
    await db.adapter.createCheckpointTable();
    const missing = { includePoi: false, prefixed: false } as CheckpointFlags;
    await db.adapter.saveCheckpoint({ osmType: "N", osmId: 1 }, missing, inputs, counts);
    const { rows } = await db.client.query(`SELECT flags FROM osm_transliterator_checkpoint`);
    expect(rows[0].flags).toStrictEqual({ ...missing, targetLangs: null });
  });

  it("stores the flags in canonical form, without any other field", async () => {
    await db.adapter.createCheckpointTable();
    const extra = { ...flags, batchSize: 500, concurrency: 8 };
    await db.adapter.saveCheckpoint({ osmType: "N", osmId: 1 }, extra, inputs, counts);
    const { rows } = await db.client.query(`SELECT flags FROM osm_transliterator_checkpoint`);
    expect(rows[0].flags).toStrictEqual(flags);
  });

  it("replaces the old position and flags on overwrite, keeping one row", async () => {
    await db.adapter.createCheckpointTable();
    await db.adapter.saveCheckpoint({ osmType: "W", osmId: 12345678901 }, flags, inputs, counts);
    await db.client.query(
      `UPDATE osm_transliterator_checkpoint
          SET flags = flags || '{"stale": true}', updated_at = '2000-01-01T00:00:00Z'`,
    );
    const next = { includePoi: false, prefixed: true, targetLangs: null };
    const nextInputs = { ...inputs, packages: ["osm-transliterator@1.0.1"] };
    const nextCounts = { ...counts, processed: 9 };
    await db.adapter.saveCheckpoint({ osmType: "N", osmId: 7 }, next, nextInputs, nextCounts);
    expect(await db.adapter.readCheckpoint()).toStrictEqual({
      position: { osmType: "N", osmId: 7 },
      flags: next,
      inputs: nextInputs,
      counts: nextCounts,
    });
    expect(await rowCount()).toBe(1);
    const { rows } = await db.client.query<{ flags: unknown; updated_at: Date }>(
      `SELECT flags, updated_at FROM osm_transliterator_checkpoint`,
    );
    expect(rows[0].flags).toStrictEqual(next);
    expect(rows[0].updated_at.getTime()).toBeGreaterThan(Date.parse("2000-01-02T00:00:00Z"));
  });

  it("finds nothing after a delete", async () => {
    await db.adapter.createCheckpointTable();
    await db.adapter.saveCheckpoint({ osmType: "R", osmId: 5 }, flags, inputs, counts);
    await db.adapter.deleteCheckpoint();
    expect(await db.adapter.readCheckpoint()).toBeUndefined();
    expect(await rowCount()).toBe(0);
  });

  it("is refused a second row by the database itself", async () => {
    await db.adapter.createCheckpointTable();
    await db.adapter.saveCheckpoint({ osmType: "R", osmId: 5 }, flags, inputs, counts);
    await expect(
      db.client.query(
        `INSERT INTO osm_transliterator_checkpoint (id, osm_type, osm_id, flags)
         VALUES (2, 'N', 1, '{}')`,
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await rowCount()).toBe(1);
  });
});
