import { gzipSync } from "node:zlib";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { gridSql, makeZip } from "../test/country-grid";
import { resetDatabase, type ThrowawayDatabase, throwawayDatabases } from "../test/throwaway-db";
import { GRID_ENTRY, sha256 } from "./adapter/country-grid-file";
import { createBoundaryLocator } from "./adapter/boundaries";
import { RUN_LOCK_KEY } from "./adapter/postgres";
import {
  ALREADY_LOADED_MESSAGE,
  RUN_GOING_MESSAGE,
  runLoadCountryGrid,
  UNFINISHED_RUN_MESSAGE,
} from "./load-country-grid";

const databases = throwawayDatabases("osmt_country_grid");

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

const hexOf = async (wkt: string): Promise<string> => {
  const { rows } = await db.client.query<{ hex: string }>(
    `SELECT encode(ST_AsEWKB(ST_GeomFromText($1, 4326)), 'hex') AS hex`,
    [wkt],
  );
  return rows[0].hex;
};

const wheelWith = async (count: number): Promise<Buffer> => {
  const canada = await hexOf("POLYGON((-80 45, -70 45, -70 50, -80 50, -80 45))");
  const rows = Array.from({ length: count }, (_, index) =>
    index === 0 ? `ca\t1.5\t${canada}` : `fr\t2\t${canada.toUpperCase()}`,
  );
  return makeZip([{ name: GRID_ENTRY, data: gzipSync(gridSql(rows)) }]);
};

const tableState = async () => {
  const { rows } = await db.client.query<{ table: string | null; index: string | null }>(
    `SELECT to_regclass('country_osm_grid')::text AS table,
            to_regclass('idx_country_osm_grid_geometry')::text AS index`,
  );
  return rows[0];
};

describe("runLoadCountryGrid", () => {
  it("loads every row with its index, and the locator finds the country", async () => {
    const wheel = await wheelWith(1201);
    const summary = await runLoadCountryGrid({
      database: client,
      readWheel: async () => wheel,
      wheelSha256: sha256(wheel),
    });
    expect(summary).toEqual({ rows: 1201, dataDate: "2024-06-10" });
    expect(await tableState()).toEqual({
      table: "country_osm_grid",
      index: "idx_country_osm_grid_geometry",
    });
    const { rows } = await db.client.query(
      `SELECT country_code, area, ST_SRID(geometry) AS srid FROM country_osm_grid
       ORDER BY country_code LIMIT 1`,
    );
    expect(rows).toEqual([{ country_code: "ca", area: 1.5, srid: 4326 }]);
    const locator = createBoundaryLocator(db.client);
    const [located] = await locator.locate([{ lat: 47, lon: -75 }]);
    expect(located.location.countryCode).toBe("ca");
  });

  it("leaves an existing table alone", async () => {
    await db.client.query("CREATE TABLE country_osm_grid (country_code varchar(2))");
    await db.client.query("INSERT INTO country_osm_grid VALUES ('xx')");
    const wheel = await wheelWith(2);
    await expect(
      runLoadCountryGrid({
        database: client,
        readWheel: async () => wheel,
        wheelSha256: sha256(wheel),
      }),
    ).rejects.toThrow(ALREADY_LOADED_MESSAGE);
    const { rows } = await db.client.query("SELECT * FROM country_osm_grid");
    expect(rows).toEqual([{ country_code: "xx" }]);
  });

  it("refuses while a run holds the run lock or is unfinished, and holds off a new run", async () => {
    const wheel = await wheelWith(2);
    const load = (database: pg.Client) =>
      runLoadCountryGrid({ database, readWheel: async () => wheel, wheelSha256: sha256(wheel) });
    const runner = new pg.Client({ connectionString: db.url });
    await runner.connect();
    try {
      await runner.query(`SELECT pg_advisory_lock(${RUN_LOCK_KEY})`);
      await expect(load(client)).rejects.toThrow(RUN_GOING_MESSAGE);
      await runner.query(`SELECT pg_advisory_unlock(${RUN_LOCK_KEY})`);
      await db.client.query(
        "CREATE TABLE osm_transliterator_checkpoint (id int PRIMARY KEY, osm_type char(1))",
      );
      await db.client.query("INSERT INTO osm_transliterator_checkpoint VALUES (1, 'N')");
      await expect(load(client)).rejects.toThrow(UNFINISHED_RUN_MESSAGE);
      expect(await tableState()).toEqual({ table: null, index: null });
      await db.client.query("DELETE FROM osm_transliterator_checkpoint");
      const loader = new pg.Client({ connectionString: db.url });
      await loader.connect();
      try {
        let acquiredDuringLoad: boolean | undefined;
        await runLoadCountryGrid({
          database: loader,
          readWheel: async () => {
            const { rows } = await runner.query<{ acquired: boolean }>(
              `SELECT pg_try_advisory_lock(${RUN_LOCK_KEY}) AS acquired`,
            );
            acquiredDuringLoad = rows[0].acquired;
            return wheel;
          },
          wheelSha256: sha256(wheel),
        });
        expect(acquiredDuringLoad).toBe(false);
      } finally {
        await loader.end();
      }
      const { rows } = await runner.query<{ acquired: boolean }>(
        `SELECT pg_try_advisory_lock(${RUN_LOCK_KEY}) AS acquired`,
      );
      expect(rows[0].acquired).toBe(true);
    } finally {
      await runner.end();
    }
  });

  it("lets only one of two loads at the same time create the table", async () => {
    const wheel = await wheelWith(1201);
    const other = new pg.Client({ connectionString: db.url });
    await other.connect();
    try {
      const load = (database: pg.Client) =>
        runLoadCountryGrid({ database, readWheel: async () => wheel, wheelSha256: sha256(wheel) });
      const results = await Promise.allSettled([load(client), load(other)]);
      expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      const failure = results.find(result => result.status === "rejected");
      expect((failure as PromiseRejectedResult).reason.message).toBe(ALREADY_LOADED_MESSAGE);
      const { rows } = await db.client.query("SELECT count(*)::int AS n FROM country_osm_grid");
      expect(rows).toEqual([{ n: 1201 }]);
    } finally {
      await other.end();
    }
  });

  it("counts a country_osm_grid of another schema on the search path as loaded", async () => {
    await db.client.query("CREATE SCHEMA IF NOT EXISTS grid_elsewhere");
    await db.client.query("CREATE TABLE grid_elsewhere.country_osm_grid (country_code text)");
    const other = new pg.Client({
      connectionString: db.url,
      options: "-c search_path=grid_elsewhere,public",
    });
    await other.connect();
    try {
      const wheel = await wheelWith(2);
      await expect(
        runLoadCountryGrid({
          database: other,
          readWheel: async () => wheel,
          wheelSha256: sha256(wheel),
        }),
      ).rejects.toThrow(ALREADY_LOADED_MESSAGE);
    } finally {
      await other.end();
      await db.client.query("DROP SCHEMA grid_elsewhere CASCADE");
    }
  });

  it("leaves nothing behind when a row cannot be inserted", async () => {
    const wheel = makeZip([
      { name: GRID_ENTRY, data: gzipSync(gridSql(["ca\t1\t0101", "fr\t1\t00"])) },
    ]);
    await expect(
      runLoadCountryGrid({
        database: client,
        readWheel: async () => wheel,
        wheelSha256: sha256(wheel),
      }),
    ).rejects.toThrow();
    expect(await tableState()).toEqual({ table: null, index: null });
    await expect(client.query("SELECT 1")).resolves.toBeDefined();
  });
});
