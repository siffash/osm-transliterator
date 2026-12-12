import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetDatabase, type ThrowawayDatabase, throwawayDatabases } from "../../test/throwaway-db";
import { createLocator, transliterateFeature } from "../index";
import { createBoundaryLocator, type Located } from "./boundaries";

const databases = throwawayDatabases("osmt_boundaries");

let db: ThrowawayDatabase;
let client: pg.Client;

beforeAll(async () => {
  db = await databases.create("main");
  client = new pg.Client({ connectionString: db.url });
  await client.connect();
}, 60_000);

afterAll(async () => {
  await client.end();
  await databases.dropAll();
}, 60_000);

beforeEach(async () => {
  await resetDatabase(db.client);
});

const box = (west: number, south: number, east: number, north: number): string =>
  `POLYGON((${west} ${south}, ${east} ${south}, ${east} ${north}, ${west} ${north}, ${west} ${south}))`;

const BIG = box(-10, -10, 10, 10);
const MIDDLE = box(-5, -5, 5, 5);
const SMALL = box(-1, -1, 1, 1);
const ACROSS_DATELINE = box(179, 10, -179, 12);
const BOWTIE = "POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))";

type Row = { type?: "N" | "W" | "R"; id: number; tags: Record<string, string>; wkt: string | null };

const insert = async (...rows: Row[]) => {
  for (const { type = "R", id, tags, wkt } of rows) {
    await db.client.query(
      `INSERT INTO features (osm_type, osm_id, tags, geom)
       VALUES ($1, $2, $3, CASE WHEN $4::text IS NULL THEN NULL ELSE ST_GeomFromText($4::text, 4326) END)`,
      [type, id, tags, wkt],
    );
  }
};

const boundary = (
  id: number,
  level: string | undefined,
  wkt: string | null,
  tags: Record<string, string> = {},
  type: "N" | "W" | "R" = "R",
): Row => ({
  type,
  id,
  tags: {
    boundary: "administrative",
    ...(level === undefined ? {} : { admin_level: level }),
    ...tags,
  },
  wkt,
});

const createGrid = async (...cells: [string, number, string][]) => {
  await db.client.query(
    `CREATE TABLE country_osm_grid (country_code text, area double precision, geometry geometry)`,
  );
  for (const [code, area, wkt] of cells) {
    await db.client.query(
      `INSERT INTO country_osm_grid VALUES ($1, $2, ST_GeomFromText($3, 4326))`,
      [code, area, wkt],
    );
  }
};

const locateAt = async (...points: [number, number][]): Promise<Located[]> =>
  createBoundaryLocator(client).locate(points.map(([lat, lon]) => ({ lat, lon })));

const locationAt = async (lat: number, lon: number) => (await locateAt([lat, lon]))[0];

describe("the boundary chain", () => {
  it("holds every administrative boundary that contains the point, the highest admin_level first", async () => {
    await insert(
      boundary(1, "4", BIG, { default_language: "fr" }),
      boundary(2, "8", SMALL),
      boundary(3, "6", MIDDLE, { default_language: "de;en" }),
      boundary(4, "10", box(20, 20, 21, 21)),
    );
    expect(await locationAt(0, 0)).toEqual({
      location: {
        chain: [
          { id: "R2" },
          { id: "R3", defaultLanguage: "de;en" },
          { id: "R1", defaultLanguage: "fr" },
        ],
      },
      withoutCountry: true,
    });
  });

  it("orders boundaries of one admin_level by area, the smaller first, then by ID", async () => {
    await insert(
      boundary(30, "8", MIDDLE),
      boundary(20, "8", SMALL),
      boundary(12, "8", BIG),
      boundary(11, "8", BIG),
    );
    const { location } = await locationAt(0, 0);
    expect(location.chain.map(item => item.id)).toEqual(["R20", "R30", "R11", "R12"]);
  });

  it("compares admin_level as a number, trimmed, decimals included", async () => {
    await insert(boundary(1, " 10 ", BIG), boundary(2, "9", BIG), boundary(3, "9.5", BIG));
    const { location } = await locationAt(0, 0);
    expect(location.chain.map(item => item.id)).toEqual(["R1", "R3", "R2"]);
  });

  it.each([
    ["no admin_level", undefined],
    ["a blank admin_level", " "],
    ["an admin_level that is not a number", "8a"],
  ])("leaves out a boundary with %s", async (_, level) => {
    await insert(boundary(1, level, BIG, { default_language: "fr" }), boundary(2, "8", BIG));
    const { location } = await locationAt(0, 0);
    expect(location.chain.map(item => item.id)).toEqual(["R2"]);
  });

  it("takes closed ways and multipolygons as well as relations", async () => {
    await insert(
      boundary(1, "8", SMALL, {}, "W"),
      boundary(
        2,
        "6",
        `MULTIPOLYGON(((-2 -2, 2 -2, 2 2, -2 2, -2 -2)), ((30 30, 31 30, 31 31, 30 30)))`,
      ),
    );
    const { location } = await locationAt(0, 0);
    expect(location.chain.map(item => item.id)).toEqual(["W1", "R2"]);
  });

  it.each<[string, Row]>([
    ["a line", boundary(1, "8", "LINESTRING(-1 -1, 1 1)")],
    ["a point", boundary(1, "8", "POINT(0 0)", {}, "N")],
    ["a NULL geom", boundary(1, "8", null)],
    ["boundary=disputed", { id: 1, tags: { boundary: "disputed", admin_level: "8" }, wkt: BIG }],
  ])("leaves out %s", async (_, row) => {
    await insert(row);
    expect((await locationAt(0, 0)).location.chain).toEqual([]);
  });

  it("leaves out a boundary whose shape is invalid, and lists it", async () => {
    await insert(boundary(7, "8", BOWTIE), boundary(3, "8", SMALL, {}, "W"), boundary(8, "4", BIG));
    const locator = createBoundaryLocator(client);
    expect((await locator.prepare()).invalid).toEqual(["R7"]);
    const [found] = await locator.locate([{ lat: 0.25, lon: 0.5 }]);
    expect(found.location.chain.map(item => item.id)).toEqual(["W3", "R8"]);
  });

  it("reports short rings in dateline boundaries and still locates valid neighbors", async () => {
    await insert(boundary(1, "4", ACROSS_DATELINE));
    await db.client.query(`INSERT INTO features (osm_type, osm_id, tags, geom)
      SELECT 'R', id, '{"boundary":"administrative","admin_level":"8"}', ST_GeomFromGeoJSON(shape)
      FROM (VALUES
        (2, '{"type":"Polygon","coordinates":[[[179,11],[-179,11],[179,11]]]}'),
        (3, '{"type":"Polygon","coordinates":[[[178,9],[-178,9],[-178,13],[178,13],[178,9]],
                                              [[179,11],[-179,11],[179,11]]]}')
      ) AS malformed(id, shape)`);

    const locator = createBoundaryLocator(client);
    expect((await locator.prepare()).invalid).toEqual(["R2", "R3"]);
    const [found] = await locator.locate([{ lat: 11, lon: 179.5 }]);
    expect(found.location.chain).toEqual([{ id: "R1" }]);
  });

  it("counts a point on a boundary's edge as inside", async () => {
    await insert(boundary(1, "8", SMALL), boundary(2, "8", box(1, -1, 3, 1)));
    const { location } = await locationAt(0, 1);
    expect(location.chain.map(item => item.id)).toEqual(["R1", "R2"]);
  });

  it("finds an unsplit dateline country on both sides and orders it by its local area", async () => {
    await insert(
      boundary(1, "2", ACROSS_DATELINE, { "ISO3166-1": "FJ", default_language: "fj" }),
      boundary(2, "2", box(175, 9, 180, 13), { "ISO3166-1": "NZ" }),
    );
    const locate = createLocator({ client });
    const fiji = { id: "R1", defaultLanguage: "fj" };
    expect(await locate(11, 179.5)).toEqual({ chain: [fiji, { id: "R2" }], countryCode: "fj" });
    for (const lon of [-179.5, -179]) {
      expect(await locate(11, lon)).toEqual({ chain: [fiji], countryCode: "fj" });
    }
    expect((await locate(11, 180)).chain).toEqual([fiji, { id: "R2" }]);
    expect(await locate(11, -180)).toEqual(await locate(11, 180));
    expect(await locate(11, 0)).toEqual({ chain: [] });
  });

  it("keeps holes, distant islands and boundaries already split at the dateline", async () => {
    await insert(
      boundary(
        1,
        "4",
        `MULTIPOLYGON(
        ((177 0,-177 0,-177 4,177 4,177 0), (179 1,-179 1,-179 3,179 3,179 1)),
        ((-2 0,2 0,2 4,-2 4,-2 0)))`,
      ),
      boundary(
        2,
        "8",
        `MULTIPOLYGON(
        ((179 1,180 1,180 3,179 3,179 1)), ((-180 1,-179 1,-179 3,-180 3,-180 1)))`,
      ),
    );
    const found = await locateAt([2, 178], [2, -178], [2, 179.5], [2, -179.5], [2, 0], [2, 90]);
    expect(found.map(({ location }) => location.chain.map(item => item.id))).toEqual([
      ["R1"],
      ["R1"],
      ["R2"],
      ["R2"],
      ["R1"],
      [],
    ]);
  });

  it("keeps a wide boundary whose edges run through Greenwich", async () => {
    await insert(boundary(1, "2", "POLYGON((-150 0,0 0,150 0,150 10,0 10,-150 10,-150 0))"));
    const found = await locateAt([5, 0], [5, 120], [5, -120], [5, 179]);
    expect(found.map(({ location }) => location.chain.length)).toEqual([1, 1, 1, 0]);
  });

  it("includes the exact edge after unwrapping without including the next OSM coordinate outside", async () => {
    await insert(
      boundary(
        1,
        "4",
        `POLYGON((
      -171.8647198 10,100 10,3.1352802 10,3.1352802 12,100 12,-171.8647198 12,-171.8647198 10
    ))`,
      ),
    );
    const found = await locateAt([11, 3.1352801], [11, 3.1352802], [11, 3.1352803]);
    expect(found.map(({ location }) => location.chain.length)).toEqual([0, 1, 1]);
  });

  it("finds the sloping edge of a dateline boundary and grid cell at its native longitude", async () => {
    const shape = "POLYGON((179 0,-128 0,-127.4 2,179 2,179 0))";
    await insert(boundary(1, "4", shape, { default_language: "en" }));
    await createGrid(["us", 1, shape]);

    const found = await locateAt([1, -127.7000001], [1, -127.7], [1, -127.6999999]);
    const inside = { chain: [{ id: "R1", defaultLanguage: "en" }], countryCode: "us" };
    expect(found.map(({ location }) => location)).toEqual([inside, inside, { chain: [] }]);
  });

  it("finds a western polygon whose first vertex is written at +180", async () => {
    const shape = "POLYGON((180 0,-128 0,-127.4 2,180 2,180 0))";
    await insert(boundary(1, "4", shape));
    const found = await locateAt([1, 180], [1, -180], [1, -179], [1, -127.7], [1, 179]);
    expect(found.map(({ location }) => location.chain.length)).toEqual([1, 1, 1, 1, 0]);
  });

  it.each([
    [90, 150, -150, -90],
    [80, 140, -160, -80],
    [-20, 100, -160, -100],
  ])("follows the edges of a wide dateline boundary starting at %i degrees", async (...lons) => {
    const shell = [
      ...lons.map(x => `${x} 10`),
      ...[...lons].reverse().map(x => `${x} 14`),
      `${lons[0]} 10`,
    ];
    const wkt = `POLYGON((${shell.join(",")}),(-179 11,179 11,179 13,-179 13,-179 11))`;
    await insert(boundary(1, "2", wkt));
    const found = await locateAt(
      [10.5, 179],
      [10.5, -179],
      [12, -179.5],
      [12, 179.5],
      [12, -60],
      [12, 0],
    );
    expect(found.map(({ location }) => location.chain.length)).toEqual([
      1,
      1,
      0,
      0,
      0,
      lons[0] < 0 ? 1 : 0,
    ]);
  });

  it("finds a boundary much larger than one piece of its index once", async () => {
    const ring = Array.from({ length: 2000 }, (_, index) => {
      const angle = (index / 2000) * 2 * Math.PI;
      return `${(10 * Math.cos(angle)).toFixed(6)} ${(10 * Math.sin(angle)).toFixed(6)}`;
    });
    await insert(boundary(1, "4", `POLYGON((${[...ring, ring[0]].join(", ")}))`));
    const found = await locateAt([0, 0], [9.9, 0], [0, -9.9], [11, 0]);
    expect(found.map(({ location }) => location.chain.map(item => item.id))).toEqual([
      ["R1"],
      ["R1"],
      ["R1"],
      [],
    ]);
  });

  it("keeps default_language exactly as stored, blank included", async () => {
    await insert(
      boundary(1, "8", SMALL, { default_language: "  " }),
      boundary(2, "6", BIG, { default_language: " FR " }),
    );
    expect((await locationAt(0, 0)).location.chain).toEqual([
      { id: "R1", defaultLanguage: "  " },
      { id: "R2", defaultLanguage: " FR " },
    ]);
  });

  it("answers several points at once, in their order, an empty list included", async () => {
    await insert(boundary(1, "8", SMALL), boundary(2, "8", box(20, 20, 21, 21)));
    const found = await locateAt([20.5, 20.5], [0, 0], [50, 50]);
    expect(found.map(({ location }) => location.chain.map(item => item.id))).toEqual([
      ["R2"],
      ["R1"],
      [],
    ]);
    expect(await locateAt()).toEqual([]);
  });

  it.each([
    ["regional", SMALL, SMALL, 3, 3],
    ["dateline", ACROSS_DATELINE, box(179, -12, -179, -10), 3, 4],
  ] as const)(
    "only probes relevant longitudes in each %s index",
    async (_, boundaryWkt, gridWkt, boundaryScans, gridScans) => {
      await insert(boundary(1, "4", boundaryWkt));
      await createGrid(["fj", 1, gridWkt]);
      const locator = createBoundaryLocator(client);
      await locator.prepare();
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL enable_seqscan = off");
        await locator.locate([
          { lat: 11, lon: -179.5 },
          { lat: -11, lon: -179.5 },
          { lat: -10, lon: 180 },
        ]);
        const { rows } =
          await client.query(`SELECT idx_scan::int AS scans FROM pg_stat_xact_user_tables
        WHERE relid IN ('pg_temp.osm_transliterator_boundaries'::regclass,
                        'pg_temp.osm_transliterator_country_grid'::regclass)
        ORDER BY relname`);
        expect(rows).toEqual([{ scans: boundaryScans }, { scans: gridScans }]);
      } finally {
        await client.query("ROLLBACK");
      }
    },
  );

  it("sees what features held when it was built, not later changes", async () => {
    await insert(boundary(1, "8", SMALL));
    const locator = createBoundaryLocator(client);
    await locator.prepare();
    await insert(boundary(2, "8", BIG));
    const [found] = await locator.locate([{ lat: 0, lon: 0 }]);
    expect(found.location.chain).toEqual([{ id: "R1" }]);
  });

  it("can be built again on the same connection", async () => {
    await insert(boundary(1, "8", SMALL));
    await locationAt(0, 0);
    await insert(boundary(2, "6", BIG));
    expect((await locationAt(0, 0)).location.chain.map(item => item.id)).toEqual(["R1", "R2"]);
  });
});

describe("the country", () => {
  const CANADA = boundary(1428125, "2", BIG, { "ISO3166-1:alpha2": "CA", default_language: "en" });

  it("takes a containing country boundary into the chain and its ISO code as the country code", async () => {
    await insert(CANADA, boundary(2, "4", SMALL, { default_language: "fr" }));
    expect(await locationAt(0, 0)).toEqual({
      location: {
        chain: [
          { id: "R2", defaultLanguage: "fr" },
          { id: "R1428125", defaultLanguage: "en" },
        ],
        countryCode: "ca",
      },
      withoutCountry: false,
    });
  });

  it.each<[string, Record<string, string>, string | undefined]>([
    ["ISO3166-1 alone", { "ISO3166-1": " CA " }, "ca"],
    ["ISO3166-1:alpha2 before ISO3166-1", { "ISO3166-1:alpha2": "CA", "ISO3166-1": "US" }, "ca"],
    ["a blank ISO3166-1:alpha2", { "ISO3166-1:alpha2": " ", "ISO3166-1": "CA" }, "ca"],
    ["a code that is not two letters", { "ISO3166-1": "CAN" }, undefined],
    ["no code", {}, undefined],
  ])("reads the country code of a containing country boundary from %s", async (_, tags, code) => {
    await insert(boundary(1, "2", BIG, tags));
    const { location, withoutCountry } = await locationAt(0, 0);
    expect(location.countryCode).toBe(code);
    expect(location.chain).toEqual([{ id: "R1" }]);
    expect(withoutCountry).toBe(false);
  });

  it("takes the code of the smallest containing country boundary", async () => {
    await insert(
      boundary(1, "2", BIG, { "ISO3166-1": "CN" }),
      boundary(2, "2", SMALL, { "ISO3166-1": "HK" }),
    );
    expect((await locationAt(0, 0)).location.countryCode).toBe("hk");
  });

  describe("from country_osm_grid", () => {
    it("matches an unsplit dateline cell only near the dateline", async () => {
      await createGrid(["fj", 10, ACROSS_DATELINE], ["gh", 20, box(-1, 10, 1, 12)]);
      const found = await locateAt([11, 179.5], [11, -179.5], [11, 0], [11, 90]);
      expect(found.map(({ location }) => location.countryCode)).toEqual([
        "fj",
        "fj",
        "gh",
        undefined,
      ]);
    });

    it("uses the same grid cells at both representations of the dateline", async () => {
      await createGrid(["fj", 10, box(179, 10, 180, 12)], ["nz", 20, box(-180, 10, -179, 12)]);
      const found = await locateAt([11, -180], [11, 180], [11, -179.5], [11, 179.5]);
      expect(found.map(({ location }) => location.countryCode)).toEqual(["fj", "fj", "nz", "fj"]);
    });

    it("takes the code of the smallest country whose cell covers the point", async () => {
      await createGrid(["cn", 900, BIG], ["hk", 1, SMALL], [" FR", 5, box(20, 20, 21, 21)]);
      const found = await locateAt([0, 0], [5, 5], [20.5, 20.5], [50, 50]);
      expect(found.map(({ location }) => location.countryCode)).toEqual([
        "hk",
        "cn",
        "fr",
        undefined,
      ]);
    });

    it("gives no code to a point outside every cell, however near one", async () => {
      await createGrid(["fr", 5, box(0, 0, 1, 1)]);
      const found = await locateAt([1.001, 0.5], [0.999, 0.5]);
      expect(found.map(({ location }) => location.countryCode)).toEqual([undefined, "fr"]);
    });

    it("comes after the code of a containing country boundary", async () => {
      await insert(boundary(1, "2", SMALL, { "ISO3166-1": "HK" }));
      await createGrid(["cn", 900, BIG]);
      expect((await locationAt(0, 0)).location.countryCode).toBe("hk");
    });

    it("is used when no containing country boundary has a usable code", async () => {
      await insert(boundary(1, "2", SMALL, { "ISO3166-1": "XYZ" }));
      await createGrid(["cn", 900, BIG]);
      expect(await locationAt(0, 0)).toEqual({
        location: { chain: [{ id: "R1" }], countryCode: "cn" },
        withoutCountry: false,
      });
    });

    it("skips cells without a geometry or a two-letter code", async () => {
      await createGrid(["", 1, SMALL], ["xyz", 1, SMALL], ["de", 9, BIG]);
      await db.client.query(`INSERT INTO country_osm_grid VALUES ('it', 1, NULL)`);
      expect((await locationAt(0, 0)).location.countryCode).toBe("de");
    });
  });

  describe("the country boundary added to the chain", () => {
    const COUNTRY = (
      id: number,
      tags: Record<string, string>,
      wkt: string | null = null,
      type: "N" | "W" | "R" = "R",
    ) => boundary(id, "2", wkt, tags, type);

    it.each(["ca", "CA", "Ca"])(
      "is the relation with that code, found for the grid's code %j even without a geom",
      async code => {
        await insert(COUNTRY(1428125, { "ISO3166-1:alpha2": "CA", default_language: "en" }));
        await createGrid([code, 9, BIG]);
        expect(await locationAt(0, 0)).toEqual({
          location: {
            chain: [{ id: "R1428125", defaultLanguage: "en" }],
            countryCode: code.toLowerCase(),
          },
          withoutCountry: false,
        });
      },
    );

    it("is found by ISO3166-1 alone, and keeps a missing or blank default_language as it is", async () => {
      await insert(
        COUNTRY(1, { "ISO3166-1": " ca " }),
        COUNTRY(2, { "ISO3166-1": "FR", default_language: " " }),
      );
      await createGrid(["ca", 9, SMALL], ["fr", 9, box(20, 20, 21, 21)]);
      const found = await locateAt([0, 0], [20.5, 20.5]);
      expect(found.map(({ location }) => location.chain)).toEqual([
        [{ id: "R1" }],
        [{ id: "R2", defaultLanguage: " " }],
      ]);
    });

    it("is the one with the lower ID when two relations have the code", async () => {
      await insert(
        COUNTRY(1428125, { "ISO3166-1:alpha2": "CA", default_language: "en" }),
        COUNTRY(9000, { "ISO3166-1": "CA", default_language: "fr" }),
      );
      await createGrid(["ca", 9, BIG]);
      expect((await locationAt(0, 0)).location.chain).toEqual([
        { id: "R9000", defaultLanguage: "fr" },
      ]);
    });

    it("reads the relation's admin_level as the chain does, so ` 2.0 ` counts", async () => {
      await insert(boundary(7, " 2.0 ", null, { "ISO3166-1": "CA" }));
      await createGrid(["ca", 9, BIG]);
      expect((await locationAt(0, 0)).location.chain).toEqual([{ id: "R7" }]);
    });

    it.each<[string, Row]>([
      ["another country's relation", COUNTRY(1, { "ISO3166-1:alpha2": "FR" })],
      ["a way", COUNTRY(1, { "ISO3166-1:alpha2": "CA" }, null, "W")],
      ["a node", COUNTRY(1, { "ISO3166-1:alpha2": "CA" }, "POINT(50 50)", "N")],
      ["admin_level=4", boundary(1, "4", null, { "ISO3166-1:alpha2": "CA" })],
      [
        "boundary=disputed",
        { id: 1, tags: { boundary: "disputed", admin_level: "2", "ISO3166-1": "CA" }, wkt: null },
      ],
    ])("is not %s", async (_, row) => {
      await insert(row);
      await createGrid(["ca", 9, BIG]);
      expect(await locationAt(0, 0)).toEqual({
        location: { chain: [], countryCode: "ca" },
        withoutCountry: true,
      });
    });

    it("is not added when the chain has a country boundary already", async () => {
      await insert(boundary(1, "2", BIG), COUNTRY(2, { "ISO3166-1": "CA" }));
      await createGrid(["ca", 9, BIG]);
      expect(await locationAt(0, 0)).toEqual({
        location: { chain: [{ id: "R1" }], countryCode: "ca" },
        withoutCountry: false,
      });
    });

    it("is missing, and so counted, without a country code", async () => {
      await insert(COUNTRY(1, { "ISO3166-1": "CA" }), boundary(2, "8", SMALL));
      expect(await locationAt(0, 0)).toEqual({
        location: { chain: [{ id: "R2" }] },
        withoutCountry: true,
      });
    });
  });
});

describe("the connection it needs", () => {
  it("says it needs one connection when the index is not on the connection it asks", async () => {
    await insert(boundary(1, "8", SMALL));
    const pool = new pg.Pool({ connectionString: db.url, max: 2 });
    try {
      const first = await pool.connect();
      const second = await pool.connect();
      const locator = createBoundaryLocator({
        query: (text, values) =>
          (text.startsWith("SELECT p.i") ? second : first).query(text, values),
      });
      await expect(locator.locate([{ lat: 0, lon: 0 }])).rejects.toThrow(
        "The boundary index is missing on this connection",
      );
      first.release();
      second.release();
    } finally {
      await pool.end();
    }
  });

  it("says the same when the build's own statements go to different connections", async () => {
    const pool = new pg.Pool({ connectionString: db.url, max: 2 });
    try {
      const connections = [await pool.connect(), await pool.connect()];
      let next = 0;
      const locator = createBoundaryLocator({
        query: (text, values) => connections[next++ % 2].query(text, values),
      });
      await expect(locator.prepare()).rejects.toThrow(
        "The boundary index is missing on this connection",
      );
      for (const connection of connections) connection.release();
    } finally {
      await pool.end();
    }
  });

  it("passes on a missing features table as the database's own error", async () => {
    await db.client.query("ALTER TABLE features RENAME TO features_away");
    try {
      const error = await createBoundaryLocator(client)
        .prepare()
        .then(
          () => undefined,
          (rejected: unknown) => rejected as Error & { code?: string },
        );
      expect(error?.message).toBe('relation "features" does not exist');
      expect(error?.code).toBe("42P01");
    } finally {
      await db.client.query("ALTER TABLE features_away RENAME TO features");
    }
  });

  it("builds the index again after a failed build", async () => {
    await db.client.query("ALTER TABLE features RENAME TO features_away");
    const locator = createBoundaryLocator(client);
    await expect(locator.prepare()).rejects.toThrow(/features/);
    await db.client.query("ALTER TABLE features_away RENAME TO features");
    await insert(boundary(1, "8", SMALL));
    const [found] = await locator.locate([{ lat: 0, lon: 0 }]);
    expect(found.location.chain).toEqual([{ id: "R1" }]);
  });
});

describe("createLocator", () => {
  it("gives the location for one point, which transliterateFeature takes as it is", async () => {
    await insert(
      boundary(61549, "4", SMALL, { default_language: "fr" }),
      boundary(1428125, "2", null, { "ISO3166-1:alpha2": "CA", default_language: "en" }),
    );
    await createGrid(["ca", 9, BIG]);
    const locate = createLocator({ client });
    const location = await locate(0.5, 0.5);
    expect(location).toEqual({
      chain: [
        { id: "R61549", defaultLanguage: "fr" },
        { id: "R1428125", defaultLanguage: "en" },
      ],
      countryCode: "ca",
    });
    expect(await locate(50, 50)).toEqual({ chain: [] });
    const result = await transliterateFeature(
      { osmType: "N", osmId: 1, tags: { place: "town", name: "Saint-Jérôme" } },
      location,
      { targetLangs: ["fr"] },
    );
    expect(result.added).toEqual({ "name:fr:x-translit": "Saint-Jérôme" });
  });
});
