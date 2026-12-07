import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OsmType } from "../core/gap-analyzer";
import {
  buildPageQuery,
  createPostgresAdapter,
  type FeatureRow,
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

type TestDatabase = { client: pg.Client; adapter: PostgresAdapter };

async function createTestDatabase(suffix: string): Promise<TestDatabase> {
  const name = `osmt_pg_read_${suffix}_${runId}`;
  await admin.query(`CREATE DATABASE ${name}`);
  createdDbs.push(name);
  const client = new pg.Client({ database: name });
  await client.connect();
  clients.push(client);
  await client.query(SETUP_SQL);
  const adapter = createPostgresAdapter({ dbUrl: `postgresql://localhost/${name}` });
  adapters.push(adapter);
  return { client, adapter };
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

describe("adapter/postgres findCountryBoundary", () => {
  let db: TestDatabase;

  const country = (
    osmId: number,
    tags: Record<string, string>,
    wkt: string | null = SQUARE,
    osmType: OsmType = "R",
  ): Row => ({
    osmType,
    osmId,
    tags: { type: "boundary", boundary: "administrative", admin_level: "2", ...tags },
    wkt,
  });

  beforeAll(async () => {
    db = await createTestDatabase("country");
  }, 60_000);

  beforeEach(async () => {
    await db.client.query("TRUNCATE features");
  });

  it.each(["ca", "CA", "Ca", " ca "])(
    "finds the relation by ISO3166-1:alpha2 for %j",
    async code => {
      await insertRows(db.client, [
        country(1428125, { "ISO3166-1:alpha2": "CA", default_language: "en" }),
      ]);
      expect(await db.adapter.findCountryBoundary(code)).toStrictEqual({
        id: "R1428125",
        defaultLanguage: "en",
      });
    },
  );

  it("finds the relation by ISO3166-1 alone", async () => {
    await insertRows(db.client, [country(1428125, { "ISO3166-1": "CA", default_language: "en" })]);
    expect(await db.adapter.findCountryBoundary("ca")).toStrictEqual({
      id: "R1428125",
      defaultLanguage: "en",
    });
  });

  it("finds the relation with a NULL geom", async () => {
    await insertRows(db.client, [
      country(1428125, { "ISO3166-1:alpha2": "CA", default_language: "en" }, null),
    ]);
    expect(await db.adapter.findCountryBoundary("ca")).toStrictEqual({
      id: "R1428125",
      defaultLanguage: "en",
    });
  });

  it("leaves defaultLanguage out when the tag is missing", async () => {
    await insertRows(db.client, [country(1428125, { "ISO3166-1:alpha2": "CA" })]);
    expect(await db.adapter.findCountryBoundary("ca")).toStrictEqual({ id: "R1428125" });
  });

  it("returns a blank default_language exactly as stored", async () => {
    await insertRows(db.client, [
      country(1428125, { "ISO3166-1:alpha2": "CA", default_language: "  " }),
    ]);
    expect(await db.adapter.findCountryBoundary("ca")).toStrictEqual({
      id: "R1428125",
      defaultLanguage: "  ",
    });
  });

  it.each([
    ["higher ID first", [9000, 1428125]],
    ["lower ID first", [1428125, 9000]],
  ])("returns the lower ID of two matches (%s)", async (_label, ids) => {
    await insertRows(
      db.client,
      ids.map(id => country(id, { "ISO3166-1:alpha2": "CA", default_language: `l${id}` })),
    );
    expect(await db.adapter.findCountryBoundary("ca")).toStrictEqual({
      id: "R9000",
      defaultLanguage: "l9000",
    });
  });

  it.each<[string, Row]>([
    ["another country's relation", country(1428125, { "ISO3166-1:alpha2": "FR" })],
    ["a matching way", country(1428125, { "ISO3166-1:alpha2": "CA" }, SQUARE, "W")],
    ["a matching node", country(1428125, { "ISO3166-1:alpha2": "CA" }, POINT, "N")],
    ["admin_level=4", country(1428125, { "ISO3166-1:alpha2": "CA", admin_level: "4" })],
    ["boundary=disputed", country(1428125, { "ISO3166-1:alpha2": "CA", boundary: "disputed" })],
  ])("returns nothing for %s", async (_label, row) => {
    await insertRows(db.client, [row]);
    expect(await db.adapter.findCountryBoundary("ca")).toBeUndefined();
  });

  it("returns nothing for a code no row has", async () => {
    await insertRows(db.client, [
      country(1428125, { "ISO3166-1:alpha2": "CA", default_language: "en" }),
    ]);
    expect(await db.adapter.findCountryBoundary("fr")).toBeUndefined();
    expect(await db.adapter.findCountryBoundary("")).toBeUndefined();
  });
});
