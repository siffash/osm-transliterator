import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OsmType } from "../core/gap-analyzer";
import type { WriteBatch } from "../core/transliteration-engine";
import {
  buildPageQuery,
  createPostgresAdapter,
  EXPORT_APPLICATION,
  type ExportSnapshot,
  type FeatureRow,
  GUARDED_COMMIT_SQL,
  HOLD_FEATURES_SQL,
  LOCATOR_APPLICATION,
  type PostgresAdapter,
  WRITER_GUARD_SQLSTATE,
} from "./postgres";

const SETUP_SQL = readFileSync(
  fileURLToPath(new URL("../../test/setup.sql", import.meta.url)),
  "utf8",
);

const runId = `${process.pid}_${Date.now()}`;

const THIS_DATABASE = "(SELECT oid FROM pg_database WHERE datname = current_database())";
const createdDbs: string[] = [];
const clients: pg.Client[] = [];
const adapters: PostgresAdapter[] = [];

let admin: pg.Client;

type TestDatabase = { client: pg.Client; adapter: PostgresAdapter; url: string };

async function createTestDatabase(suffix: string): Promise<TestDatabase> {
  const name = `osmt_pg_read_${suffix}_${runId}`;
  await admin.query(`CREATE DATABASE ${name}`);
  createdDbs.push(name);
  const client = new pg.Client({ database: name });
  await client.connect();
  clients.push(client);
  await client.query(SETUP_SQL);
  const url = `postgresql://localhost/${name}`;
  const adapter = createPostgresAdapter({ dbUrl: url });
  adapters.push(adapter);
  return { client, adapter, url };
}

type Row = {
  osmType: OsmType;
  osmId: number;
  tags: Record<string, string>;
  wkt: string | null;
};

async function insertRows(client: pg.Client, rows: Row[]): Promise<void> {
  for (const { osmType, osmId, tags, wkt } of rows) {
    await client.query(
      `INSERT INTO features (osm_type, osm_id, tags, geom)
       VALUES ($1, $2, $3, CASE WHEN $4::text IS NULL THEN NULL ELSE ST_GeomFromText($4::text, 4326) END)`,
      [osmType, osmId, tags, wkt],
    );
  }
}

const idOf = ({ osmType, osmId }: { osmType: OsmType; osmId: number }): string =>
  `${osmType}${osmId}`;

const compareRows = (a: Row, b: Row): number =>
  a.osmType === b.osmType ? a.osmId - b.osmId : a.osmType < b.osmType ? -1 : 1;

const POINT = "POINT(-73.56 45.5)";

const node = (osmId: number, tags: Record<string, string>, wkt: string | null = POINT): Row => ({
  osmType: "N",
  osmId,
  tags,
  wkt,
});

const way = (osmId: number, tags: Record<string, string>, wkt: string | null): Row => ({
  osmType: "W",
  osmId,
  tags,
  wkt,
});

const relation = (osmId: number, tags: Record<string, string>, wkt: string | null): Row => ({
  osmType: "R",
  osmId,
  tags,
  wkt,
});

const SQUARE = "POLYGON((-73.6 45.4, -73.5 45.4, -73.5 45.5, -73.6 45.5, -73.6 45.4))";
const L_SHAPE = "POLYGON((0 0, 10 0, 10 1, 1 1, 1 10, 0 10, 0 0))";
const ROAD = "LINESTRING(-73.6 45.5, -73.58 45.52, -73.55 45.51, -73.5 45.56)";
const RIVER = "LINESTRING(-71.3 46.8, -71.2 46.85, -71.1 46.83, -71.0 46.9, -70.9 46.95)";
const BOWTIE = "POLYGON((0 0, 2 2, 2 0, 0 2, 0 0))";
const ANTIMERIDIAN = "POLYGON((179 -16, -179 -16, -179 -18, 179 -18, 179 -16))";
const ANTIMERIDIAN_SPLIT =
  "MULTIPOLYGON(((179 -16, 180 -16, 180 -18, 179 -18, 179 -16)), ((-180 -16, -179 -16, -179 -18, -180 -18, -180 -16)))";
const PRIME_MERIDIAN = "POLYGON((-1 50, 1 50, 1 52, -1 52, -1 50))";

const ALWAYS_IN_SCOPE: Row[] = [
  node(10, { name: "Place", place: "city" }),
  node(11, { name: "Peak", natural: "peak" }),
  node(12, { name: "Junction", highway: "motorway_junction" }),
  node(13, { name: "Spring", waterway: "spring" }),
  node(14, { name: "Monument", historic: "monument" }),
  node(15, { name: "Park", leisure: "park" }),
  node(16, { name: "Tower", man_made: "tower" }),
  node(17, { name: "Airport", aeroway: "aerodrome" }),
  node(18, { name: "Station", railway: "station" }),
  node(19, { name: "Statue", historic: "monument", tourism: "attraction" }),
  node(20, { "name:fr": "Sommet", "name:en": "Summit", natural: "peak" }),
  node(21, { "name:etymology": "Someone", highway: "residential" }),
  node(22, { name: "", place: "hamlet" }),
  way(12345678901, { name: "Big ID road", highway: "primary" }, ROAD),
  relation(30, { name: "River system", type: "waterway" }, RIVER),
  relation(31, { name: "Region", boundary: "administrative", admin_level: "4" }, SQUARE),
  relation(32, { name: "River", type: "waterway", waterway: "river" }, RIVER),
];

const POI_ONLY: Row[] = [
  node(40, { name: "Cafe", amenity: "cafe" }),
  node(41, { name: "Bakery", shop: "bakery" }),
  node(42, { name: "Hotel", tourism: "hotel" }),
  node(43, { name: "Office", office: "company" }),
  node(44, { name: "Brewery", craft: "brewery" }),
  node(45, { name: "Clinic", healthcare: "clinic" }),
];

const NEVER_IN_SCOPE: Row[] = [
  node(50, { place: "town" }),
  node(51, { official_name: "Unnamed", place: "town" }),
  node(52, { namefr: "Wrong key", place: "town" }),
  node(53, { name: "Building", building: "yes" }),
  node(54, { name: "Nothing" }),
  way(55, { name: "Forest", landuse: "forest" }, SQUARE),
  way(56, { name: "Not a relation", type: "waterway" }, RIVER),
  relation(57, { name: "Forest area", type: "multipolygon", landuse: "forest" }, SQUARE),
  relation(58, { name: "Route", type: "route" }, RIVER),
  relation(59, { name: "National park", boundary: "national_park" }, SQUARE),
  relation(60, { name: "Protected", boundary: "protected_area" }, SQUARE),
  relation(61, { type: "waterway", waterway: "river" }, RIVER),
  node(62, { amenity: "cafe", healthcare: "clinic" }),
];

const GEOMETRY_ROWS = {
  point: node(100, { name: "Point", place: "village" }, "POINT(-73.5673 45.5017)"),
  road: way(200, { name: "Road", highway: "residential" }, ROAD),
  river: way(201, { name: "River", waterway: "river" }, RIVER),
  lake: way(202, { name: "Lake", natural: "water" }, L_SHAPE),
  boundary: relation(
    203,
    { name: "Area", boundary: "administrative" },
    `MULTIPOLYGON(${SQUARE.slice("POLYGON".length)})`,
  ),
  nullGeom: way(204, { name: "No geometry", natural: "water" }, null),
  bowtie: way(205, { name: "Bowtie", natural: "water" }, BOWTIE),
  afterBowtie: way(206, { name: "After bowtie", natural: "water" }, SQUARE),
  antimeridian: way(207, { name: "Fiji-ish", natural: "water" }, ANTIMERIDIAN),
  antimeridianSplit: way(208, { name: "Split", natural: "water" }, ANTIMERIDIAN_SPLIT),
  primeMeridian: way(209, { name: "Greenwich", natural: "water" }, PRIME_MERIDIAN),
  emptyGeom: way(210, { name: "Empty geometry", natural: "water" }, "GEOMETRYCOLLECTION EMPTY"),
};

const IN_SCOPE = [...ALWAYS_IN_SCOPE, ...Object.values(GEOMETRY_ROWS)];
const ALL_ROWS = [...IN_SCOPE, ...POI_ONLY, ...NEVER_IN_SCOPE];

const shuffled = <T>(items: T[]): T[] =>
  items
    .map((item, index) => ({ item, key: (index * 7919) % 101 }))
    .sort((a, b) => a.key - b.key)
    .map(({ item }) => item);

const collect = async (
  rows: AsyncIterable<FeatureRow>,
  limit = Number.POSITIVE_INFINITY,
): Promise<FeatureRow[]> => {
  const collected: FeatureRow[] = [];
  for await (const row of rows) {
    collected.push(row);
    if (collected.length === limit) break;
  }
  return collected;
};

const waitUntil = async (condition: () => Promise<boolean>): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("the condition never came true");
};

const readAll = (adapter: PostgresAdapter, includePoi: boolean): Promise<FeatureRow[]> =>
  collect(adapter.readFeatures({ includePoi }));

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

describe("adapter/postgres read query", () => {
  let db: TestDatabase;
  let withoutPoi: FeatureRow[];
  let withPoi: FeatureRow[];

  const rowOf = (row: Row): FeatureRow => {
    const found = withoutPoi.find(feature => idOf(feature) === idOf(row));
    if (!found) throw new Error(`${idOf(row)} was not returned`);
    return found;
  };

  beforeAll(async () => {
    db = await createTestDatabase("main");
    await insertRows(db.client, shuffled(ALL_ROWS));
    withoutPoi = await readAll(db.adapter, false);
    withPoi = await readAll(db.adapter, true);
  }, 60_000);

  describe("scope", () => {
    it("returns only the in-scope classes without --include-poi", () => {
      expect(withoutPoi.map(idOf).sort()).toEqual(IN_SCOPE.map(idOf).sort());
    });

    it("adds the POI-only classes with --include-poi", () => {
      expect(withPoi.map(idOf).sort()).toEqual([...IN_SCOPE, ...POI_ONLY].map(idOf).sort());
    });

    it("returns a feature matching a default class and a POI class without --include-poi", () => {
      expect(withoutPoi.map(idOf)).toContain("N19");
    });

    it("treats a feature with only name:<lang> tags as named", () => {
      expect(withoutPoi.map(idOf)).toContain("N20");
    });

    it("treats a feature whose only name-like tag is name:etymology as named", () => {
      expect(withoutPoi.map(idOf)).toContain("N21");
    });

    it("treats a blank name as named", () => {
      expect(withoutPoi.map(idOf)).toContain("N22");
    });

    it("returns a named relation tagged type=waterway without a waterway tag", () => {
      expect(withoutPoi.map(idOf)).toContain("R30");
    });

    it("leaves out a relation of another type with none of the classes, and a way tagged type=waterway", () => {
      expect(withPoi.map(idOf)).not.toContain("R58");
      expect(withPoi.map(idOf)).not.toContain("W56");
    });

    it("leaves out unnamed features, even with --include-poi", () => {
      expect(withPoi.map(idOf)).not.toContain("R61");
      expect(withPoi.map(idOf)).not.toContain("N62");
      expect(withPoi.map(idOf)).not.toContain("N50");
    });

    it("tests boundary=administrative by value", () => {
      expect(withoutPoi.map(idOf)).toContain("R31");
      expect(withPoi.map(idOf)).not.toContain("R59");
      expect(withPoi.map(idOf)).not.toContain("R60");
    });
  });

  describe("countFeatures", () => {
    it.each([false, true])(
      "counts exactly the features that readFeatures gives with includePoi %s",
      async includePoi => {
        expect(await db.adapter.countFeatures({ includePoi })).toBe(
          (includePoi ? withPoi : withoutPoi).length,
        );
      },
    );

    it("ends a count that waits for features when its signal is aborted, and leaves the pool working", async () => {
      const locker = new pg.Client({ connectionString: db.url });
      await locker.connect();
      try {
        await locker.query("BEGIN; LOCK TABLE features IN ACCESS EXCLUSIVE MODE");
        const stop = new AbortController();
        const reason = new Error("run over");
        const counting = db.adapter.countFeatures({ includePoi: false, signal: stop.signal });
        const settled = counting.catch((error: unknown) => error);
        await waitUntil(async () => {
          const { rows } = await db.client.query(
            `SELECT 1 FROM pg_locks WHERE relation = to_regclass('features') AND NOT granted`,
          );
          return rows.length > 0;
        });
        const startedAt = Date.now();
        stop.abort(reason);
        expect(await settled).toBe(reason);
        expect(Date.now() - startedAt).toBeLessThan(2_000);
      } finally {
        await locker.query("ROLLBACK");
        await locker.end();
      }
      const { rows } = await db.client.query(
        `SELECT count(*)::int AS waiting FROM pg_locks
         WHERE relation = to_regclass('features') AND NOT granted`,
      );
      expect(rows[0].waiting).toBe(0);
      expect(await db.adapter.countFeatures({ includePoi: false })).toBe(withoutPoi.length);
    });

    it("rejects at once with the reason of a signal already aborted", async () => {
      const stop = new AbortController();
      const reason = new Error("run over");
      stop.abort(reason);
      await expect(
        db.adapter.countFeatures({ includePoi: false, signal: stop.signal }),
      ).rejects.toBe(reason);
    });
  });

  describe("order and paging", () => {
    it("returns rows sorted by type, then numeric ID", () => {
      expect(withoutPoi.map(idOf)).toEqual([...IN_SCOPE].sort(compareRows).map(idOf));
    });

    it("returns osmId as a number and lat/lon as numbers or null", () => {
      for (const row of withPoi) {
        expect(typeof row.osmId).toBe("number");
        expect(row.lat === null || typeof row.lat === "number").toBe(true);
        expect(row.lon === null || typeof row.lon === "number").toBe(true);
      }
      expect(rowOf(way(12345678901, {}, null)).osmId).toBe(12345678901);
    });

    it("returns each row's tags as an object", () => {
      expect(rowOf(node(20, {})).tags).toEqual({
        "name:fr": "Sommet",
        "name:en": "Summit",
        natural: "peak",
      });
    });

    it("resumes right after a checkpoint position, not from the start", async () => {
      const expected = [...IN_SCOPE].sort(compareRows);
      const index = expected.findIndex(row => idOf(row) === "R31");
      const rows = await collect(
        db.adapter.readFeatures({ includePoi: false, after: { osmType: "R", osmId: 31 } }),
      );
      expect(rows.map(idOf)).toEqual(expected.slice(index + 1).map(idOf));
    });

    it("resumes after a position that is not itself in scope", async () => {
      const rows = await collect(
        db.adapter.readFeatures({ includePoi: false, after: { osmType: "N", osmId: 50 } }),
        1,
      );
      expect(rows.map(idOf)).toEqual(["N100"]);
    });

    it("limits each page to the page size", async () => {
      const { rows } = await db.client.query<{ osm_type: OsmType; osm_id: string }>(
        buildPageQuery({ includePoi: false, limit: 3 }),
      );
      expect(rows.map(row => idOf({ osmType: row.osm_type, osmId: Number(row.osm_id) }))).toEqual(
        withoutPoi.slice(0, 3).map(idOf),
      );
    });

    it("reads everything in pages, in the same order as one big page", async () => {
      for (const pageSize of [1, 4, withoutPoi.length, withoutPoi.length + 1]) {
        const rows: FeatureRow[] = [];
        for await (const row of db.adapter.readFeatures({ includePoi: false, pageSize })) {
          rows.push(row);
        }
        expect(rows).toEqual(withoutPoi);
      }
    });

    it("rejects a page size that is not a positive integer", async () => {
      for (const pageSize of [0, -1, 1.5]) {
        await expect(
          db.adapter.readFeatures({ includePoi: false, pageSize }).next(),
        ).rejects.toThrow(RangeError);
      }
    });

    it("reads in pages from a position", async () => {
      const rows: FeatureRow[] = [];
      const after = { osmType: "N" as const, osmId: 100 };
      for await (const row of db.adapter.readFeatures({ includePoi: true, after, pageSize: 2 })) {
        rows.push(row);
      }
      expect(rows).toEqual(withPoi.slice(withPoi.findIndex(row => idOf(row) === "N100") + 1));
    });
  });

  describe("point", () => {
    const covers = async (row: Row, tolerance = 0): Promise<boolean> => {
      const { lat, lon } = rowOf(row);
      const { rows } = await db.client.query<{ ok: boolean }>(
        `SELECT ST_DWithin(ST_SetSRID(ST_MakePoint($1::float8, $2::float8), 4326), geom, $3::float8) AS ok
           FROM features WHERE osm_type = $4 AND osm_id = $5`,
        [lon, lat, tolerance, row.osmType, row.osmId],
      );
      return rows[0].ok;
    };

    it("gives a point feature its own coordinates", () => {
      expect(rowOf(GEOMETRY_ROWS.point)).toMatchObject({ lat: 45.5017, lon: -73.5673 });
    });

    it("puts a road's point on the road", async () => {
      expect(await covers(GEOMETRY_ROWS.road, 1e-9)).toBe(true);
    });

    it("puts a river's point on the river", async () => {
      expect(await covers(GEOMETRY_ROWS.river, 1e-9)).toBe(true);
      expect(await covers(relation(30, {}, null), 1e-9)).toBe(true);
    });

    it("puts a shape's point on or inside the shape, even when its centroid is outside", async () => {
      expect(await covers(GEOMETRY_ROWS.lake)).toBe(true);
      expect(await covers(GEOMETRY_ROWS.boundary)).toBe(true);
    });

    it("returns a feature with a NULL geom with null lat and lon", () => {
      expect(rowOf(GEOMETRY_ROWS.nullGeom)).toMatchObject({ lat: null, lon: null });
    });

    it("returns a feature whose point is NULL (an empty geometry) with null lat and lon", () => {
      expect(rowOf(GEOMETRY_ROWS.emptyGeom)).toMatchObject({ lat: null, lon: null });
    });

    it("returns a broken shape with null lat and lon, without disturbing its page", async () => {
      const { rows } = await db.client.query<{ valid: boolean; is_null: boolean }>(
        `SELECT ST_IsValid(geom) AS valid, geom IS NULL AS is_null
           FROM features WHERE osm_type = 'W' AND osm_id = 205`,
      );
      expect(rows).toEqual([{ valid: false, is_null: false }]);

      const page = await collect(
        db.adapter.readFeatures({
          includePoi: false,
          after: { osmType: "W", osmId: 201 },
          pageSize: 4,
        }),
        4,
      );
      expect(page.map(idOf)).toEqual(["W202", "W204", "W205", "W206"]);
      expect(page[2]).toMatchObject({ lat: null, lon: null });
      for (const neighbour of [page[0], page[3]]) {
        expect(neighbour.lat).toEqual(expect.any(Number));
        expect(neighbour.lon).toEqual(expect.any(Number));
      }
      expect(page[0]).toEqual(rowOf(GEOMETRY_ROWS.lake));
      expect(page[3]).toEqual(rowOf(GEOMETRY_ROWS.afterBowtie));
      expect(await covers(GEOMETRY_ROWS.lake)).toBe(true);
      expect(await covers(GEOMETRY_ROWS.afterBowtie)).toBe(true);
    });

    describe("antimeridian", () => {
      const expectNearAntimeridian = ({ lat, lon }: FeatureRow) => {
        expect(lat).toBeGreaterThanOrEqual(-18);
        expect(lat).toBeLessThanOrEqual(-16);
        expect(Math.abs(lon!)).toBeGreaterThanOrEqual(179);
        expect(Math.abs(lon!)).toBeLessThanOrEqual(180);
      };

      it("puts the point of a shape crossing ±180° unsplit near the antimeridian, where the plain point lands far away", async () => {
        const { rows } = await db.client.query<{ lon: number }>(
          `SELECT ST_X(ST_PointOnSurface(ST_GeomFromText($1::text, 4326))) AS lon`,
          [ANTIMERIDIAN],
        );
        expect(Math.abs(rows[0].lon)).toBeLessThan(179);
        expectNearAntimeridian(rowOf(GEOMETRY_ROWS.antimeridian));
      });

      it("puts the point of the same shape split at ±180° near the antimeridian", () => {
        expectNearAntimeridian(rowOf(GEOMETRY_ROWS.antimeridianSplit));
      });

      it("keeps the plain point for a shape across 0° longitude", async () => {
        const { rows } = await db.client.query<{ lat: number; lon: number }>(
          `SELECT ST_Y(p) AS lat, ST_X(p) AS lon
             FROM (SELECT ST_PointOnSurface(ST_GeomFromText($1::text, 4326)) AS p) AS plain`,
          [PRIME_MERIDIAN],
        );
        const { lat, lon } = rowOf(GEOMETRY_ROWS.primeMeridian);
        expect({ lat, lon }).toEqual(rows[0]);
      });
    });
  });
});

describe("adapter/postgres page query plan", () => {
  type PlanNode = {
    "Node Type": string;
    "Relation Name"?: string;
    "Index Cond"?: string;
    Plans?: PlanNode[];
  };

  const findFeaturesScan = (plan: PlanNode): PlanNode | undefined => {
    if (plan["Relation Name"] === "features") return plan;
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

  it("jumps to the position with an Index Scan whose Index Cond holds the comparison", async () => {
    const { text, values } = buildPageQuery({
      includePoi: false,
      after: { osmType: "R", osmId: 5000 },
      limit: 1000,
    });
    const scan = await explain(text, values);
    expect(scan["Node Type"]).toBe("Index Scan");
    expect(scan["Index Cond"]).toMatch(/ROW\(osm_type, osm_id\) > ROW\(/);
  });

  it("loses the Index Cond when $1 is cast to text", async () => {
    const { text, values } = buildPageQuery({
      includePoi: false,
      after: { osmType: "R", osmId: 5000 },
      limit: 1000,
    });
    const textCast = text.replace("($1, $2)", "($1::text, $2)");
    expect(textCast).not.toBe(text);
    const scan = await explain(textCast, values);
    expect(scan["Index Cond"]).toBeUndefined();
  });
});

describe("adapter/postgres openLocator", () => {
  let db: TestDatabase;
  const others: pg.Client[] = [];

  beforeAll(async () => {
    db = await createTestDatabase("locator");
  }, 60_000);

  beforeEach(async () => {
    await db.client.query("TRUNCATE features");
    await insertRows(db.client, [
      {
        osmType: "R",
        osmId: 61549,
        tags: { boundary: "administrative", admin_level: "4", default_language: "fr" },
        wkt: SQUARE,
      },
      {
        osmType: "R",
        osmId: 1428125,
        tags: { boundary: "administrative", admin_level: "2", "ISO3166-1": "CA" },
        wkt: null,
      },
    ]);
  });

  afterEach(async () => {
    for (const client of others.splice(0)) await client.end().catch(() => undefined);
  });

  const applicationsOnline = async (): Promise<string[]> =>
    (
      await db.client.query<{ application_name: string }>(
        `SELECT application_name FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid()
         ORDER BY application_name`,
      )
    ).rows.map(row => row.application_name);

  it.each([
    [
      "islands at the dateline and Greenwich",
      "MULTIPOLYGON(((178 0,-175 0,-175 4,178 4,178 0)),((-2 10,2 10,2 14,-2 14,-2 10)))",
    ],
    [
      "a hole crossing the dateline",
      "POLYGON((178 0,-175 0,-175 4,178 4,178 0),(179 1,-179 1,-179 3,179 3,179 1))",
    ],
  ])("locates the CLI feature point inside its country with %s", async (_description, wkt) => {
    await insertRows(db.client, [
      relation(
        1,
        { name: "Islands", boundary: "administrative", admin_level: "2", "ISO3166-1": "FJ" },
        wkt,
      ),
    ]);
    const [{ lat, lon }] = await readAll(db.adapter, false);
    expect(lat).not.toBeNull();
    expect(lon).not.toBeNull();
    const locator = await db.adapter.openLocator();
    try {
      expect(await locator.locate([{ lat: lat!, lon: lon! }])).toEqual([
        { location: { chain: [{ id: "R1" }], countryCode: "fj" }, withoutCountry: false },
      ]);
    } finally {
      await locator.close();
    }
  });

  it("builds the index on a connection of its own, which it closes, while the run holds features", async () => {
    const lock = await db.adapter.lockRun();
    if (!lock.acquired) throw new Error("expected the lock");
    try {
      await lock.holdFeatures();
      const locator = await db.adapter.openLocator();
      expect(await applicationsOnline()).toContain(LOCATOR_APPLICATION);
      expect(locator.invalid).toEqual([]);
      expect(await locator.locate([{ lat: 45.45, lon: -73.55 }])).toEqual([
        {
          location: { chain: [{ id: "R61549", defaultLanguage: "fr" }] },
          withoutCountry: true,
        },
      ]);
      await locator.close();
      expect(await applicationsOnline()).not.toContain(LOCATOR_APPLICATION);
    } finally {
      await lock.release();
    }
  });

  it("finds the country boundary through country_osm_grid", async () => {
    await db.client.query(
      `CREATE TABLE country_osm_grid (country_code varchar(2), area double precision, geometry geometry);
       INSERT INTO country_osm_grid VALUES ('ca', 1, ST_GeomFromText('${SQUARE}', 4326))`,
    );
    try {
      const locator = await db.adapter.openLocator();
      try {
        expect(await locator.locate([{ lat: 45.45, lon: -73.55 }])).toEqual([
          {
            location: {
              chain: [{ id: "R61549", defaultLanguage: "fr" }, { id: "R1428125" }],
              countryCode: "ca",
            },
            withoutCountry: false,
          },
        ]);
      } finally {
        await locator.close();
      }
    } finally {
      await db.client.query("DROP TABLE country_osm_grid");
    }
  });

  it("puts what failed in front of a build error, and leaves no connection open", async () => {
    await db.client.query("ALTER TABLE features RENAME COLUMN tags TO other_tags");
    try {
      const error = await db.adapter.openLocator().then(
        () => undefined,
        (rejected: unknown) => rejected as Error,
      );
      expect(error?.message).toMatch(/^Building the boundary index: column "tags" does not exist/);
      expect(await applicationsOnline()).not.toContain(LOCATOR_APPLICATION);
    } finally {
      await db.client.query("ALTER TABLE features RENAME COLUMN other_tags TO tags");
    }
  });

  it("names the sessions in its way when features stays locked past the lock timeout", async () => {
    const adapter = createPostgresAdapter({ dbUrl: db.url, featuresLockTimeoutMs: 200 });
    adapters.push(adapter);
    const blocker = new pg.Client({ connectionString: db.url, application_name: "blocker" });
    await blocker.connect();
    others.push(blocker);
    await blocker.query("BEGIN; LOCK TABLE features IN ACCESS EXCLUSIVE MODE");
    const error = await adapter.openLocator().then(
      () => undefined,
      (rejected: unknown) => rejected as Error & { cause?: { code?: string } },
    );
    await blocker.query("ROLLBACK");
    expect(error?.message).toMatch(
      /^Could not read features within 200 ms to find the boundaries; it is locked by:\n {2}pid \d+ \(user \S+, application blocker, AccessExclusiveLock\): /,
    );
    expect(error?.message).toMatch(/\nRerun the same command later; it resumes\.$/);
    expect(error?.cause?.code).toBe("55P03");
    expect(await applicationsOnline()).not.toContain(LOCATOR_APPLICATION);
  });
});

describe("adapter/postgres readImportInfo", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase("import_info");
  }, 60_000);

  beforeEach(async () => {
    await db.client.query("DROP TABLE IF EXISTS features");
    await db.client.query("DROP TABLE IF EXISTS osm2pgsql_properties");
    await db.client.query(SETUP_SQL);
  });

  const featuresOid = async (): Promise<number> => {
    const { rows } = await db.client.query<{ oid: string }>(
      `SELECT 'features'::regclass::oid AS oid`,
    );
    return Number(rows[0].oid);
  };

  it("reads the features table's OID and osm2pgsql's current_timestamp", async () => {
    expect(await db.adapter.readImportInfo()).toStrictEqual({
      featuresTable: await featuresOid(),
      hasOsm2pgsqlProperties: true,
      dataDate: "2026-12-04T21:19:52Z",
    });
  });

  it("gives a re-created features table a different OID", async () => {
    const before = await db.adapter.readImportInfo();
    await db.client.query("DROP TABLE features");
    await db.client.query(
      `CREATE TABLE features (osm_type char(1) NOT NULL, osm_id bigint NOT NULL, tags jsonb,
                              geom geometry(Geometry, 4326))`,
    );
    const after = await db.adapter.readImportInfo();
    expect(after.featuresTable).toBe(await featuresOid());
    expect(after.featuresTable).not.toBe(before.featuresTable);
  });

  it("leaves dataDate out when osm2pgsql_properties has no current_timestamp", async () => {
    await db.client.query(`DELETE FROM osm2pgsql_properties`);
    expect(await db.adapter.readImportInfo()).toStrictEqual({
      featuresTable: await featuresOid(),
      hasOsm2pgsqlProperties: true,
    });
  });

  it("says so when there is no osm2pgsql_properties table", async () => {
    await db.client.query("DROP TABLE osm2pgsql_properties");
    expect(await db.adapter.readImportInfo()).toStrictEqual({
      featuresTable: await featuresOid(),
      hasOsm2pgsqlProperties: false,
    });
  });

  it("reads the OID of country_osm_grid, which a reload changes", async () => {
    const create = `CREATE TABLE country_osm_grid (country_code varchar(2), area double precision, geometry geometry)`;
    const gridOid = async (): Promise<number> =>
      Number(
        (await db.client.query<{ oid: string }>(`SELECT 'country_osm_grid'::regclass::oid AS oid`))
          .rows[0].oid,
      );
    await db.client.query(create);
    try {
      const before = await db.adapter.readImportInfo();
      expect(before).toStrictEqual({
        featuresTable: await featuresOid(),
        countryGrid: await gridOid(),
        hasOsm2pgsqlProperties: true,
        dataDate: "2026-12-04T21:19:52Z",
      });
      await db.client.query("DROP TABLE country_osm_grid");
      await db.client.query(create);
      expect((await db.adapter.readImportInfo()).countryGrid).not.toBe(before.countryGrid);
    } finally {
      await db.client.query("DROP TABLE country_osm_grid");
    }
  });

  it("leaves featuresTable out when there is no features table", async () => {
    await db.client.query("DROP TABLE features");
    expect(await db.adapter.readImportInfo()).toStrictEqual({
      hasOsm2pgsqlProperties: true,
      dataDate: "2026-12-04T21:19:52Z",
    });
  });
});

describe("adapter/postgres lockRun", () => {
  let db: TestDatabase;
  const extraAdapters: PostgresAdapter[] = [];

  const otherAdapter = (): PostgresAdapter => {
    const adapter = createPostgresAdapter({ dbUrl: db.url });
    extraAdapters.push(adapter);
    return adapter;
  };

  beforeAll(async () => {
    db = await createTestDatabase("lock");
  }, 60_000);

  afterAll(async () => {
    for (const adapter of extraAdapters) await adapter.close().catch(() => undefined);
  });

  it("lets one run hold the lock and tells a second one who holds it", async () => {
    const first = await db.adapter.lockRun();
    expect(first.acquired).toBe(true);
    const second = await otherAdapter().lockRun();
    const { rows } = await db.client.query<{ pid: number }>(
      `SELECT pid FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND database = ${THIS_DATABASE}`,
    );
    expect(rows).toHaveLength(1);
    expect(second).toStrictEqual({ acquired: false, holderPid: rows[0].pid });
    if (first.acquired) await first.release();
    const third = await otherAdapter().lockRun();
    expect(third.acquired).toBe(true);
    if (third.acquired) await third.release();
  });

  it("is a lock per database: another database's run is not blocked", async () => {
    const other = await createTestDatabase("lock_other");
    const first = await db.adapter.lockRun();
    const second = await other.adapter.lockRun();
    expect([first.acquired, second.acquired]).toEqual([true, true]);
    if (first.acquired) await first.release();
    if (second.acquired) await second.release();
  });

  it("confirms a held lock, and fails with exit-3 material once its connection is gone", async () => {
    const lock = await db.adapter.lockRun();
    if (!lock.acquired) throw new Error("expected the lock");
    await lock.confirm();
    await db.client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND database = ${THIS_DATABASE}`,
    );
    const error = await lock.confirm().then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).toMatch(/^Lost the database connection that holds the run lock: /);
    expect(error?.cause).toBeInstanceOf(Error);
    await lock.release().catch(() => undefined);
    const again = await otherAdapter().lockRun();
    expect(again.acquired).toBe(true);
    if (again.acquired) await again.release();
  });

  it("is released when the adapter is closed", async () => {
    const adapter = otherAdapter();
    expect((await adapter.lockRun()).acquired).toBe(true);
    await adapter.close();
    const next = await db.adapter.lockRun();
    expect(next.acquired).toBe(true);
    if (next.acquired) await next.release();
  });
});

describe("adapter/postgres export", () => {
  let db: TestDatabase;
  const extraAdapters: PostgresAdapter[] = [];

  const otherAdapter = (): PostgresAdapter => {
    const adapter = createPostgresAdapter({ dbUrl: db.url });
    extraAdapters.push(adapter);
    return adapter;
  };

  const readAll = async (snapshot: ExportSnapshot): Promise<string[]> => {
    const ids: string[] = [];
    for await (const feature of snapshot.readNamedFeatures()) {
      ids.push(`${feature.osmType}${feature.osmId} ${JSON.stringify(feature.tags)}`);
    }
    return ids;
  };

  beforeAll(async () => {
    db = await createTestDatabase("export");
  }, 60_000);

  beforeEach(async () => {
    await db.client.query("TRUNCATE features");
    await db.client.query("DROP TABLE IF EXISTS osm_transliterator_checkpoint");
    await insertRows(db.client, [
      { osmType: "W", osmId: 7, tags: { highway: "primary", "name:fr": "Rue" }, wkt: null },
      { osmType: "R", osmId: 3, tags: { "name:en:x-translit": "Lake" }, wkt: null },
      { osmType: "N", osmId: 20, tags: { place: "town", "name:de": "Stadt" }, wkt: null },
      { osmType: "N", osmId: 3, tags: { place: "town", "name:ru": "Город" }, wkt: null },
      { osmType: "N", osmId: 5, tags: { place: "town", name: "Only name" }, wkt: null },
      { osmType: "W", osmId: 2, tags: { highway: "primary" }, wkt: null },
    ]);
  });

  afterAll(async () => {
    for (const adapter of extraAdapters) await adapter.close().catch(() => undefined);
  });

  it("reads the features with a name:* key, nodes, then ways, then relations, each by ID", async () => {
    const snapshot = await db.adapter.openExportSnapshot();
    try {
      expect(await readAll(snapshot)).toEqual([
        'N3 {"place":"town","name:ru":"Город"}',
        'N20 {"place":"town","name:de":"Stadt"}',
        'W7 {"highway":"primary","name:fr":"Rue"}',
        'R3 {"name:en:x-translit":"Lake"}',
      ]);
      expect(snapshot.importInfo).toMatchObject({
        hasOsm2pgsqlProperties: true,
        dataDate: "2026-12-04T21:19:52Z",
      });
      expect(snapshot.importInfo.featuresTable).toEqual(expect.any(Number));
      expect(snapshot.checkpoint).toBeUndefined();
    } finally {
      await snapshot.close();
    }
  });

  it("reads more than one page of rows", async () => {
    for (let id = 100; id < 2600; id++) {
      await db.client.query(
        `INSERT INTO features (osm_type, osm_id, tags) VALUES ('N', $1, '{"name:fr": "x"}')`,
        [id],
      );
    }
    const snapshot = await db.adapter.openExportSnapshot();
    try {
      const ids = (await readAll(snapshot)).map(line => line.split(" ")[0]);
      expect(ids).toHaveLength(2504);
      expect(ids.slice(0, 3)).toEqual(["N3", "N20", "N100"]);
      expect(ids.slice(-3)).toEqual(["N2599", "W7", "R3"]);
    } finally {
      await snapshot.close();
    }
  });

  it("sees the table as it was when the snapshot was opened", async () => {
    const snapshot = await db.adapter.openExportSnapshot();
    try {
      await db.client.query(
        `INSERT INTO features (osm_type, osm_id, tags) VALUES ('N', 4, '{"name:fr": "Later"}')`,
      );
      await db.client.query(`UPDATE features SET tags = tags || '{"name:it": "x"}'`);
      expect(await readAll(snapshot)).toEqual([
        'N3 {"place":"town","name:ru":"Город"}',
        'N20 {"place":"town","name:de":"Stadt"}',
        'W7 {"highway":"primary","name:fr":"Rue"}',
        'R3 {"name:en:x-translit":"Lake"}',
      ]);
    } finally {
      await snapshot.close();
    }
  });

  it("reports a saved checkpoint, and none for an empty or missing table", async () => {
    const without = await db.adapter.openExportSnapshot();
    expect(without.checkpoint).toBeUndefined();
    await without.close();
    await db.adapter.createCheckpointTable();
    const empty = await db.adapter.openExportSnapshot();
    expect(empty.checkpoint).toBeUndefined();
    await empty.close();
    await db.adapter.saveCheckpoint(
      { osmType: "W", osmId: 7 },
      { includePoi: false, targetLangs: null },
      {},
      {},
    );
    const saved = await db.adapter.openExportSnapshot();
    expect(saved.checkpoint).toEqual({ osmType: "W", osmId: 7 });
    await saved.close();
  });

  it("reads in a read-only transaction on a connection named for the export", async () => {
    const snapshot = await db.adapter.openExportSnapshot();
    try {
      const { rows } = await db.client.query<{ state: string }>(
        `SELECT state FROM pg_stat_activity
          WHERE application_name = $1 AND datname = current_database()`,
        [EXPORT_APPLICATION],
      );
      expect(rows).toEqual([{ state: "idle in transaction" }]);
    } finally {
      await snapshot.close();
    }
    const { rows } = await db.client.query(
      `SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database()`,
      [EXPORT_APPLICATION],
    );
    expect(rows).toEqual([]);
  });

  it("lets exports share the lock, and keeps a run out while any export holds it", async () => {
    const first = await db.adapter.lockExport();
    const second = await otherAdapter().lockExport();
    expect([first.acquired, second.acquired]).toEqual([true, true]);
    const run = await otherAdapter().lockRun();
    expect(run.acquired).toBe(false);
    if (first.acquired) await first.release();
    expect((await otherAdapter().lockRun()).acquired).toBe(false);
    if (second.acquired) await second.release();
    const free = await otherAdapter().lockRun();
    expect(free.acquired).toBe(true);
    const blocked = await db.adapter.lockExport();
    const { rows } = await db.client.query<{ pid: number }>(
      `SELECT pid FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND database = ${THIS_DATABASE}`,
    );
    expect(blocked).toStrictEqual({ acquired: false, holderPid: rows[0].pid });
    if (free.acquired) await free.release();
  });

  it("releases the export lock when the adapter is closed", async () => {
    const adapter = otherAdapter();
    expect((await adapter.lockExport()).acquired).toBe(true);
    await adapter.close();
    const run = await db.adapter.lockRun();
    expect(run.acquired).toBe(true);
    if (run.acquired) await run.release();
  });
});

describe("adapter/postgres holding features during a run", () => {
  let db: TestDatabase;
  const others: pg.Client[] = [];
  const extraAdapters: PostgresAdapter[] = [];

  const otherSession = async (): Promise<pg.Client> => {
    const client = new pg.Client({ connectionString: db.url });
    await client.connect();
    others.push(client);
    return client;
  };

  const pidOf = async (client: pg.Client): Promise<number> =>
    (await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0].pid;

  const held = async (adapter: PostgresAdapter = db.adapter) => {
    const lock = await adapter.lockRun();
    if (!lock.acquired) throw new Error("expected the lock");
    await lock.holdFeatures();
    return lock;
  };

  const rejectionOf = async (promise: Promise<unknown>): Promise<Error> => {
    try {
      await promise;
    } catch (error) {
      return error as Error;
    }
    throw new Error("expected a rejection");
  };

  const waitUntilWaiting = async (pid: number): Promise<void> => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rows } = await db.client.query(
        `SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted`,
        [pid],
      );
      if (rows.length > 0) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`pid ${pid} never waited for a lock`);
  };

  const tagsOfN1 = async (): Promise<Record<string, string>> =>
    (await db.client.query(`SELECT tags FROM features WHERE osm_type = 'N' AND osm_id = 1`)).rows[0]
      .tags;

  const batch = (value: string, key = "name:de:x-translit"): WriteBatch => ({
    entries: [{ osmType: "N", osmId: 1, tags: { [key]: value } }],
  });

  beforeAll(async () => {
    db = await createTestDatabase("hold");
  }, 60_000);

  beforeEach(async () => {
    await db.client.query("TRUNCATE features");
    await insertRows(db.client, [
      { osmType: "N", osmId: 1, tags: { place: "village", name: "Lakeview" }, wkt: POINT },
    ]);
  });

  afterEach(async () => {
    for (const client of others.splice(0)) await client.end().catch(() => undefined);
  });

  afterAll(async () => {
    for (const adapter of extraAdapters) await adapter.close().catch(() => undefined);
  });

  it("commits each of its own writes at once, and still reads", async () => {
    const lock = await held();
    try {
      expect(await db.adapter.write(batch("Lakeview"))).toStrictEqual({ "name:de:x-translit": 1 });
      expect((await tagsOfN1())["name:de:x-translit"]).toBe("Lakeview");
      const rows: string[] = [];
      for await (const row of db.adapter.readFeatures({ includePoi: false })) {
        rows.push(`${row.osmType}${row.osmId}`);
      }
      expect(rows).toEqual(["N1"]);
      await lock.confirm();
    } finally {
      await lock.release();
    }
  });

  it("makes another session's write wait, and stops at its own next write, naming that session", async () => {
    const lock = await held();
    const other = await otherSession();
    const otherPid = await pidOf(other);
    const otherWrite = other.query(
      `UPDATE features SET tags = tags || '{"name:en": "Other"}' WHERE osm_id = 1`,
    );
    await waitUntilWaiting(otherPid);
    const error = await rejectionOf(db.adapter.write(batch("Lakeview")));
    expect(error.message).toMatch(
      /^Another session is writing to features, which only osm-transliterator may do while a run is unfinished:\n/,
    );
    expect(error.message).toContain(
      `\n  pid ${otherPid} (user ${process.env.USER}, RowExclusiveLock, waiting): UPDATE features SET tags = tags || '{"name:en": "Other"}' WHERE osm_id = 1\n`,
    );
    expect(error.message).toMatch(
      /\nStop that session or let it finish, then rerun the same command to resume\.$/,
    );
    await lock.release();
    await otherWrite;
    expect(await tagsOfN1()).toStrictEqual({
      place: "village",
      name: "Lakeview",
      "name:en": "Other",
    });
  });

  it("refuses to start while another session has written to features in an open transaction", async () => {
    const other = await otherSession();
    const otherPid = await pidOf(other);
    await other.query(`BEGIN; UPDATE features SET tags = tags WHERE osm_id = 1`);
    const lock = await db.adapter.lockRun();
    if (!lock.acquired) throw new Error("expected the lock");
    try {
      const error = await rejectionOf(lock.holdFeatures());
      expect(error.message).toContain(
        `\n  pid ${otherPid} (user ${process.env.USER}, RowExclusiveLock): `,
      );
    } finally {
      await lock.release();
      await other.query("ROLLBACK");
    }
  });

  it("gives up after its lock timeout, naming the session that holds features", async () => {
    const adapter = createPostgresAdapter({ dbUrl: db.url, featuresLockTimeoutMs: 300 });
    extraAdapters.push(adapter);
    const other = await otherSession();
    const otherPid = await pidOf(other);
    await other.query(`BEGIN; LOCK TABLE features IN SHARE UPDATE EXCLUSIVE MODE`);
    const lock = await adapter.lockRun();
    if (!lock.acquired) throw new Error("expected the lock");
    try {
      const error = await rejectionOf(lock.holdFeatures());
      expect(error.message).toMatch(/^Could not lock features within 300 ms; it is locked by:\n/);
      expect(error.message).toContain(
        `\n  pid ${otherPid} (user ${process.env.USER}, ShareUpdateExclusiveLock): BEGIN; LOCK TABLE features IN SHARE UPDATE EXCLUSIVE MODE\n`,
      );
      expect(error.message).toMatch(/\nRerun the same command later; it resumes\.$/);
      expect(error.cause).toMatchObject({ code: "55P03" });
      expect(await adapter.write(batch("Pool"))).toStrictEqual({ "name:de:x-translit": 1 });
    } finally {
      await lock.release();
      await other.query("ROLLBACK");
    }
  });

  it("sends a guard with its commit that refuses to commit while a writer waits", async () => {
    const run = await otherSession();
    const other = await otherSession();
    const otherPid = await pidOf(other);
    await run.query(HOLD_FEATURES_SQL);
    await run.query(`UPDATE features SET tags = tags || '{"name:fr": "Run"}' WHERE osm_id = 1`);
    const otherWrite = other.query(
      `UPDATE features SET tags = tags || '{"name:en": "Other"}' WHERE osm_id = 1`,
    );
    await waitUntilWaiting(otherPid);
    const error = await rejectionOf(run.query(GUARDED_COMMIT_SQL));
    expect(error).toMatchObject({
      code: WRITER_GUARD_SQLSTATE,
      message: "another session is waiting to write to features",
    });
    await run.query("ROLLBACK");
    await otherWrite;
    expect(await tagsOfN1()).toStrictEqual({
      place: "village",
      name: "Lakeview",
      "name:en": "Other",
    });
  });

  it("lets the guard pass when nobody waits, and commits", async () => {
    const run = await otherSession();
    await run.query(HOLD_FEATURES_SQL);
    await run.query(`UPDATE features SET tags = tags || '{"name:fr": "Run"}' WHERE osm_id = 1`);
    await run.query(GUARDED_COMMIT_SQL);
    expect((await tagsOfN1())["name:fr"]).toBe("Run");
  });

  it("hands features to a connection that asked before the commit, ahead of a writer that asked later", async () => {
    const active = await otherSession();
    const standby = await otherSession();
    const other = await otherSession();
    const standbyPid = await pidOf(standby);
    const otherPid = await pidOf(other);
    await active.query(HOLD_FEATURES_SQL);
    await active.query(`UPDATE features SET tags = tags || '{"name:fr": "Run"}' WHERE osm_id = 1`);
    const asked = standby.query(HOLD_FEATURES_SQL);
    await waitUntilWaiting(standbyPid);
    const otherWrite = other.query(
      `UPDATE features SET tags = tags || '{"name:en": "Other"}' WHERE osm_id = 1`,
    );
    await waitUntilWaiting(otherPid);
    await active.query("COMMIT");
    await asked;
    await new Promise(resolve => setTimeout(resolve, 200));
    const { rows } = await db.client.query(
      `SELECT pid, mode, granted FROM pg_locks
       WHERE locktype = 'relation' AND relation = 'features'::regclass AND pid IN ($1, $2)
       ORDER BY pid`,
      [standbyPid, otherPid],
    );
    expect(rows).toEqual(
      [
        { pid: standbyPid, mode: "ShareLock", granted: true },
        { pid: otherPid, mode: "RowExclusiveLock", granted: false },
      ].sort((a, b) => a.pid - b.pid),
    );
    await standby.query("ROLLBACK");
    await otherWrite;
  });

  it("holds features at every moment, passing it between its two connections at each write", async () => {
    const holders = async (): Promise<number[]> =>
      (
        await db.client.query<{ pid: number }>(
          `SELECT pid FROM pg_locks
           WHERE locktype = 'relation' AND relation = 'features'::regclass
             AND mode = 'ShareLock' AND granted`,
        )
      ).rows.map(row => row.pid);
    const lock = await held();
    try {
      const first = await holders();
      expect(first).toHaveLength(1);
      expect(await db.adapter.write(batch("One"))).toStrictEqual({ "name:de:x-translit": 1 });
      const second = await holders();
      expect(second).toHaveLength(1);
      expect(second).not.toEqual(first);
      expect(await db.adapter.write(batch("Two", "name:fr:x-translit"))).toStrictEqual({
        "name:fr:x-translit": 1,
      });
      expect(await holders()).toEqual(first);
      expect(await tagsOfN1()).toMatchObject({
        "name:de:x-translit": "One",
        "name:fr:x-translit": "Two",
      });
    } finally {
      await lock.release();
    }
    expect(await holders()).toEqual([]);
  });

  it("reads features while a session waits to empty it, and stops at its next write, naming that session", async () => {
    const lock = await held();
    const other = await otherSession();
    const otherPid = await pidOf(other);
    const otherTruncate = other.query(`TRUNCATE features`);
    await waitUntilWaiting(otherPid);
    try {
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("the read waited behind TRUNCATE")), 5000),
      );
      const read = (async () => {
        const rows: string[] = [];
        for await (const row of db.adapter.readFeatures({ includePoi: false })) {
          rows.push(`${row.osmType}${row.osmId}`);
        }
        return rows;
      })();
      expect(await Promise.race([read, timeout])).toEqual(["N1"]);
      const error = await rejectionOf(db.adapter.write(batch("Lakeview")));
      expect(error.message).toContain(
        `\n  pid ${otherPid} (user ${process.env.USER}, AccessExclusiveLock, waiting): TRUNCATE features\n`,
      );
    } finally {
      await lock.release();
      await otherTruncate;
    }
  });

  it("neither reads nor writes features once released, or once a write has failed", async () => {
    const lock = await held();
    const other = await otherSession();
    const otherPid = await pidOf(other);
    const otherWrite = other.query(
      `UPDATE features SET tags = tags || '{"name:en": "Other"}' WHERE osm_id = 1`,
    );
    await waitUntilWaiting(otherPid);
    await rejectionOf(db.adapter.write(batch("First")));
    const notHeld =
      /^features is no longer held by this run, so the run may neither read nor write it any more$/;
    expect((await rejectionOf(db.adapter.write(batch("Second")))).message).toMatch(notHeld);
    await lock.release();
    await otherWrite;
    expect((await rejectionOf(db.adapter.write(batch("Third")))).message).toMatch(notHeld);
    const read = db.adapter.readFeatures({ includePoi: false });
    expect((await rejectionOf(read.next())).message).toMatch(notHeld);
    expect((await tagsOfN1())["name:de:x-translit"]).toBeUndefined();
  });

  it("bounds every lock wait of its pool by the same timeout", async () => {
    const adapter = createPostgresAdapter({ dbUrl: db.url, featuresLockTimeoutMs: 300 });
    extraAdapters.push(adapter);
    const { rows } = await adapter.pool.query<{ lock_timeout: string }>(`SHOW lock_timeout`);
    expect(rows).toEqual([{ lock_timeout: "300ms" }]);
  });

  it("keeps its lock connection through the server's idle and transaction timeouts", async () => {
    const name = db.url.slice(db.url.lastIndexOf("/") + 1);
    const settings = [
      "idle_session_timeout",
      "idle_in_transaction_session_timeout",
      "transaction_timeout",
    ];
    for (const setting of settings) {
      await db.client.query(`ALTER DATABASE ${name} SET ${setting} = '300ms'`);
    }
    const adapter = createPostgresAdapter({ dbUrl: db.url });
    adapter.pool.on("error", () => undefined);
    extraAdapters.push(adapter);
    try {
      const lock = await adapter.lockRun();
      if (!lock.acquired) throw new Error("expected the lock");
      await new Promise(resolve => setTimeout(resolve, 800));
      await lock.holdFeatures();
      await new Promise(resolve => setTimeout(resolve, 800));
      await lock.confirm();
      expect(await adapter.write(batch("Lakeview"))).toStrictEqual({ "name:de:x-translit": 1 });
      await new Promise(resolve => setTimeout(resolve, 800));
      await lock.confirm();
      await lock.release();
    } finally {
      for (const setting of settings) {
        await db.client.query(`ALTER DATABASE ${name} RESET ${setting}`);
      }
    }
  });

  it("lets other sessions write again once released", async () => {
    const lock = await held();
    await lock.release();
    const other = await otherSession();
    await other.query(`SET statement_timeout = 2000`);
    await other.query(`UPDATE features SET tags = tags || '{"name:en": "Other"}' WHERE osm_id = 1`);
    expect((await tagsOfN1())["name:en"]).toBe("Other");
  });
});
