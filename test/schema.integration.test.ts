import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const LUA_CONFIG = fileURLToPath(new URL("../import/features.lua", import.meta.url));
const SETUP_SQL = fileURLToPath(new URL("./setup.sql", import.meta.url));
const TINY_OSM = fileURLToPath(new URL("./fixtures/tiny.osm", import.meta.url));

const SLANTED_LAKE_WAY_ID = 106;

const runId = `${process.pid}_${Date.now()}`;
const importedDb = `osmt_schema_import_${runId}`;
const setupDb = `osmt_schema_setup_${runId}`;
const unprojectedDb = `osmt_schema_3857_${runId}`;
const createdDbs: string[] = [];
const clients: pg.Client[] = [];

let admin: pg.Client;
let imported: pg.Client;
let setup: pg.Client;
let workDir: string;

async function createDatabase(name: string): Promise<pg.Client> {
  await admin.query(`CREATE DATABASE ${name}`);
  createdDbs.push(name);
  const client = new pg.Client({ database: name });
  await client.connect();
  clients.push(client);
  return client;
}

function importWithOsm2pgsql(database: string, luaConfig: string): void {
  execFileSync(
    "osm2pgsql",
    ["-O", "flex", "-S", luaConfig, "--slim", "--drop", "-d", database, TINY_OSM],
    { stdio: "pipe" },
  );
}

async function importedDatabase(name: string, luaConfig: string): Promise<pg.Client> {
  const client = await createDatabase(name);
  await client.query("CREATE EXTENSION IF NOT EXISTS postgis");
  importWithOsm2pgsql(name, luaConfig);
  return client;
}

interface OsmWay {
  nodeRefs: string[];
  tags: Record<string, string>;
}

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g, (_entity, name: string) =>
    name.startsWith("#x")
      ? String.fromCodePoint(parseInt(name.slice(2), 16))
      : name.startsWith("#")
        ? String.fromCodePoint(Number(name.slice(1)))
        : XML_ENTITIES[name],
  );
}

function parseAttributes(text: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of text.matchAll(/(\w+)="([^"]*)"/g)) {
    attributes[match[1]] = decodeXml(match[2]);
  }
  return attributes;
}

function parseTinyOsm(): {
  nodes: Map<string, { lat: string; lon: string }>;
  ways: Map<number, OsmWay>;
} {
  const xml = readFileSync(TINY_OSM, "utf8");
  const nodes = new Map<string, { lat: string; lon: string }>();
  for (const match of xml.matchAll(/<node\s([^>]*?)\/?>/g)) {
    const { id, lat, lon } = parseAttributes(match[1]);
    nodes.set(id, { lat, lon });
  }
  const ways = new Map<number, OsmWay>();
  for (const match of xml.matchAll(/<way\s([^>]*)>([\s\S]*?)<\/way>/g)) {
    const { id } = parseAttributes(match[1]);
    const nodeRefs = [...match[2].matchAll(/<nd\s([^>]*)\/>/g)].map(
      nd => parseAttributes(nd[1]).ref,
    );
    const tags: Record<string, string> = {};
    for (const tag of match[2].matchAll(/<tag\s([^>]*)\/>/g)) {
      const { k, v } = parseAttributes(tag[1]);
      tags[k] = v;
    }
    ways.set(Number(id), { nodeRefs, tags });
  }
  return { nodes, ways };
}

async function columnsOf(client: pg.Client, table = "features") {
  const { rows } = await client.query(
    `SELECT column_name, data_type, udt_name, character_maximum_length, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY column_name`,
    [table],
  );
  return rows;
}

async function currentTimestampOf(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ value: string }>(
    `SELECT value FROM osm2pgsql_properties WHERE property = 'current_timestamp'`,
  );
  return rows.map(row => row.value);
}

async function geometryColumnsOf(client: pg.Client) {
  const { rows } = await client.query(
    `SELECT f_geometry_column, type, srid, coord_dimension
       FROM geometry_columns
      WHERE f_table_schema = 'public' AND f_table_name = 'features'
      ORDER BY f_geometry_column`,
  );
  return rows;
}

async function indexesOf(client: pg.Client) {
  const { rows } = await client.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'features'`,
  );
  return rows
    .map(({ indexdef }) => {
      const match = /\bUSING\s+(\w+)\s+\((.*)\)/.exec(indexdef);
      if (!match) throw new Error(`Unrecognized index definition: ${indexdef}`);
      return { method: match[1], columns: match[2].split(",").map(column => column.trim()) };
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

async function triggersOf(client: pg.Client) {
  const { rows } = await client.query(
    `SELECT trigger_name FROM information_schema.triggers
      WHERE event_object_schema = 'public' AND event_object_table = 'features'`,
  );
  return rows;
}

async function wayRow(client: pg.Client, osmId: number) {
  const { rows } = await client.query<{
    tags: Record<string, string>;
    geometry_type: string | null;
    point_on_track: boolean | null;
  }>(
    `SELECT tags,
            GeometryType(geom) AS geometry_type,
            ST_DWithin(ST_PointOnSurface(geom), geom, 1e-9) AS point_on_track
       FROM features
      WHERE osm_type = 'W' AND osm_id = $1::bigint`,
    [String(osmId)],
  );
  return rows;
}

beforeAll(async () => {
  admin = new pg.Client({ database: "postgres" });
  await admin.connect();
  workDir = mkdtempSync(join(tmpdir(), "osmt-schema-"));
  imported = await importedDatabase(importedDb, LUA_CONFIG);
  setup = await createDatabase(setupDb);
  await setup.query(readFileSync(SETUP_SQL, "utf8"));
}, 120_000);

afterAll(async () => {
  for (const client of clients) await client.end().catch(() => undefined);
  for (const name of createdDbs) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin?.end();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
}, 60_000);

describe("features table: osm2pgsql import vs test/setup.sql", () => {
  it("has the same columns, types and nullability", async () => {
    const expected = await columnsOf(imported);
    expect(expected.map(column => column.column_name)).toEqual([
      "geom",
      "osm_id",
      "osm_type",
      "tags",
    ]);
    expect(await columnsOf(setup)).toEqual(expected);
  });

  it("has the same geometry column type and SRID 4326", async () => {
    const expected = await geometryColumnsOf(imported);
    expect(expected).toEqual([
      { f_geometry_column: "geom", type: "GEOMETRY", srid: 4326, coord_dimension: 2 },
    ]);
    expect(await geometryColumnsOf(setup)).toEqual(expected);
  });

  it("has the ID btree and geometry GiST indexes in both", async () => {
    const expected = [
      { method: "btree", columns: ["osm_type", "osm_id"] },
      { method: "gist", columns: ["geom"] },
    ];
    expect(await indexesOf(imported)).toEqual(expected);
    expect(await indexesOf(setup)).toEqual(expected);
  });

  it("has no trigger left on features", async () => {
    expect(await triggersOf(imported)).toEqual([]);
    expect(await triggersOf(setup)).toEqual([]);
  });
});

describe("osm2pgsql_properties: osm2pgsql import vs test/setup.sql", () => {
  it("has the same columns, types and nullability", async () => {
    const expected = await columnsOf(imported, "osm2pgsql_properties");
    expect(expected.map(column => column.column_name)).toEqual(["property", "value"]);
    expect(await columnsOf(setup, "osm2pgsql_properties")).toEqual(expected);
  });

  it("has one current_timestamp in both: the newest object's timestamp, in the same format", async () => {
    expect(await currentTimestampOf(imported)).toEqual(["2026-12-04T21:19:52Z"]);
    expect(await currentTimestampOf(setup)).toEqual(["2026-12-04T21:19:52Z"]);
  });
});

describe("import/features.lua filter", () => {
  it("imports only objects with a name, a name:* key or boundary=administrative", async () => {
    const { rows } = await imported.query(
      `SELECT osm_type || osm_id AS id FROM features ORDER BY osm_type, osm_id`,
    );
    expect(rows.map(row => row.id)).toEqual([
      "N1",
      "N3",
      "R201",
      "W101",
      "W102",
      "W103",
      "W104",
      "W105",
      "W106",
      "W108",
    ]);
  });
});

describe("import/features.lua geometries", () => {
  it("imports the named nodes and the small relation", async () => {
    const { rows } = await imported.query(
      `SELECT osm_type, osm_id::text AS osm_id, GeometryType(geom) AS geometry_type
         FROM features WHERE osm_type IN ('N', 'R') ORDER BY osm_type, osm_id`,
    );
    expect(rows).toEqual([
      { osm_type: "N", osm_id: "1", geometry_type: "POINT" },
      { osm_type: "N", osm_id: "3", geometry_type: "POINT" },
      { osm_type: "R", osm_id: "201", geometry_type: "POLYGON" },
    ]);
  });

  it.each([
    ["railway with area=no", 101, "LINESTRING"],
    ["railway without area", 102, "LINESTRING"],
    ["pedestrian square with area=yes", 103, "POLYGON"],
    ["lake", 104, "POLYGON"],
    ["administrative boundary way", 105, "POLYGON"],
  ])("stores the closed %s (way %i) as %s", async (_label, osmId, geometryType) => {
    const rows = await wayRow(imported, osmId);
    expect(rows).toHaveLength(1);
    expect(rows[0].geometry_type).toBe(geometryType);
  });

  it.each([101, 102])("puts the railway way %i's point on the track itself", async osmId => {
    const rows = await wayRow(imported, osmId);
    expect(rows[0].point_on_track).toBe(true);
  });
});

describe("no row lost at import", () => {
  const { nodes, ways } = parseTinyOsm();
  const slantedLake = ways.get(SLANTED_LAKE_WAY_ID)!;
  const ringWkt = `POLYGON((${slantedLake.nodeRefs
    .map(ref => `${nodes.get(ref)!.lon} ${nodes.get(ref)!.lat}`)
    .join(",")}))`;

  it("uses a ring valid in 4326 but self-intersecting in 3857", async () => {
    const { rows } = await imported.query<{ valid_4326: boolean; valid_3857: boolean }>(
      `SELECT ST_IsValid(g) AS valid_4326, ST_IsValid(ST_Transform(g, 3857)) AS valid_3857
         FROM (SELECT ST_GeomFromText($1::text, 4326) AS g) AS ring`,
      [ringWkt],
    );
    expect(rows).toEqual([{ valid_4326: true, valid_3857: false }]);
  });

  it("keeps that way's row with exactly its tags", async () => {
    const rows = await wayRow(imported, SLANTED_LAKE_WAY_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0].tags).toEqual(slantedLake.tags);
  });

  it("reports whether a config without projection = 4326 drops it", async () => {
    const original = readFileSync(LUA_CONFIG, "utf8");
    const withoutProjection = original.replace(/,\s*projection\s*=\s*4326/, "");
    expect(withoutProjection).not.toBe(original);
    const luaCopy = join(workDir, "features-without-projection.lua");
    writeFileSync(luaCopy, withoutProjection);
    const client = await importedDatabase(unprojectedDb, luaCopy);
    const rows = await wayRow(client, SLANTED_LAKE_WAY_ID);
    console.log(
      `Without projection = 4326, way ${SLANTED_LAKE_WAY_ID} was ${
        rows.length === 0 ? "DROPPED" : "kept"
      } at import.`,
    );
  }, 120_000);
});
