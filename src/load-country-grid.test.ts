import { describe, expect, it } from "vitest";
import {
  ALREADY_LOADED_MESSAGE,
  formatLoadCountryGridSummary,
  GRID_LOAD_LOCK_KEY,
  loadCountryGridExitCode,
  type GridDatabase,
  loadGrid,
  LOAD_COUNTRY_GRID_USAGE,
  mainLoadCountryGrid,
  NO_POSTGIS_MESSAGE,
  parseLoadCountryGridFlags,
  RUN_GOING_MESSAGE,
  runLoadCountryGrid,
  UNFINISHED_RUN_MESSAGE,
} from "./load-country-grid";
import { HttpStatusError } from "./adapter/country-grid-file";
import { RUN_LOCK_KEY } from "./adapter/postgres";
import { EXIT_CODES, main, type MainIo, USAGE } from "./main";

const capture = () => {
  const out = { stdout: "", stderr: "", exitCode: undefined as number | undefined };
  const io: MainIo = {
    stdout: text => {
      out.stdout += text;
    },
    stderr: text => {
      out.stderr += text;
    },
    setExitCode: code => {
      out.exitCode = code;
    },
  };
  return { out, io };
};

type Target = {
  present: boolean;
  postgis: boolean;
  checkpoint_table?: boolean;
  checkpointRow?: boolean;
  runGoing?: boolean;
};

const fakeDatabase = ({ checkpointRow = false, runGoing = false, ...target }: Target) => {
  const statements: string[] = [];
  const database: GridDatabase = {
    query: (async (text: string) => {
      statements.push(text.split("\n")[0]);
      if (text.includes("pg_try_advisory_lock_shared")) return { rows: [{ acquired: !runGoing }] };
      if (text.includes("to_regclass")) {
        return { rows: [{ checkpoint_table: false, ...target }] };
      }
      if (text.includes("osm_transliterator_checkpoint")) {
        return { rows: [{ present: checkpointRow }] };
      }
      return { rows: [] };
    }) as unknown as GridDatabase["query"],
  };
  return { database, statements };
};

const GRID = {
  dataDate: "2024-06-10",
  rows: Array.from({ length: 1001 }, () => ({ countryCode: "ca", area: 1, geometry: "00" })),
};

describe("parseLoadCountryGridFlags", () => {
  it("reads --db-url and the optional --wheel", () => {
    expect(parseLoadCountryGridFlags(["--db-url", "postgres://localhost/osm"])).toEqual({
      help: false,
      options: { dbUrl: "postgres://localhost/osm" },
    });
    expect(
      parseLoadCountryGridFlags(["--db-url", "postgres://localhost/osm", "--wheel", "n.whl"]),
    ).toEqual({ help: false, options: { dbUrl: "postgres://localhost/osm", wheel: "n.whl" } });
  });

  it("requires --db-url, and a value for --wheel", () => {
    expect(() => parseLoadCountryGridFlags([])).toThrow("Missing required flag --db-url");
    expect(() =>
      parseLoadCountryGridFlags(["--db-url", "postgres://localhost/osm", "--wheel", " "]),
    ).toThrow("Missing required flag --wheel");
  });

  it("refuses unknown, repeated and positional arguments", () => {
    expect(() => parseLoadCountryGridFlags(["--db-url", "x", "--bogus"])).toThrow(/--bogus/);
    expect(() => parseLoadCountryGridFlags(["--db-url", "x", "--db-url", "y"])).toThrow(
      "--db-url is given more than once",
    );
    expect(() => parseLoadCountryGridFlags(["--db-url", "x", "extra"])).toThrow();
  });

  it("finds --help anywhere before --", () => {
    expect(parseLoadCountryGridFlags(["--bogus", "--help"])).toEqual({ help: true });
    expect(() => parseLoadCountryGridFlags(["--", "--help"])).toThrow();
  });
});

describe("loadGrid", () => {
  it("creates, fills in batches, indexes and analyzes the table in one transaction", async () => {
    const { database, statements } = fakeDatabase({ present: false, postgis: true });
    await loadGrid(database, GRID);
    expect(statements).toEqual([
      "BEGIN",
      "SET LOCAL lock_timeout = '10s'",
      `SELECT pg_advisory_xact_lock(${GRID_LOAD_LOCK_KEY})`,
      "SELECT (to_regclass('public.country_osm_grid') IS NOT NULL",
      "CREATE TABLE public.country_osm_grid (",
      "INSERT INTO public.country_osm_grid (country_code, area, geometry)",
      "INSERT INTO public.country_osm_grid (country_code, area, geometry)",
      "INSERT INTO public.country_osm_grid (country_code, area, geometry)",
      "CREATE INDEX idx_country_osm_grid_geometry ON public.country_osm_grid USING gist (geometry)",
      "ANALYZE public.country_osm_grid",
      "COMMIT",
    ]);
  });

  it("rolls back when the table exists or PostGIS is missing", async () => {
    const present = fakeDatabase({ present: true, postgis: true });
    await expect(loadGrid(present.database, GRID)).rejects.toThrow(ALREADY_LOADED_MESSAGE);
    expect(present.statements.at(-1)).toBe("ROLLBACK");
    const noPostgis = fakeDatabase({ present: false, postgis: false });
    await expect(loadGrid(noPostgis.database, GRID)).rejects.toThrow(NO_POSTGIS_MESSAGE);
    expect(noPostgis.statements.at(-1)).toBe("ROLLBACK");
  });

  it("rolls back on a stop signal", async () => {
    const { database, statements } = fakeDatabase({ present: false, postgis: true });
    const controller = new AbortController();
    controller.abort(new Error("Stopped by SIGINT"));
    await expect(loadGrid(database, GRID, controller.signal)).rejects.toThrow("Stopped by SIGINT");
    expect(statements).not.toContain("COMMIT");
    expect(statements.at(-1)).toBe("ROLLBACK");
  });

  it("reports a table created meanwhile by another session as already loaded", async () => {
    const statements: string[] = [];
    const database: GridDatabase = {
      query: (async (text: string) => {
        statements.push(text.split("\n")[0]);
        if (text.startsWith("CREATE TABLE")) {
          throw Object.assign(new Error('relation "country_osm_grid" already exists'), {
            code: "42P07",
          });
        }
        return { rows: [{ present: false, postgis: true, checkpoint_table: false }] };
      }) as unknown as GridDatabase["query"],
    };
    await expect(loadGrid(database, GRID)).rejects.toThrow(ALREADY_LOADED_MESSAGE);
    expect(statements.at(-1)).toBe("ROLLBACK");
  });
});

describe("runLoadCountryGrid", () => {
  const neverRead = async (): Promise<Buffer> => {
    throw new Error("the wheel was read");
  };

  it("takes the run lock in shared mode and checks the database before reading the wheel, then releases the lock", async () => {
    const { database, statements } = fakeDatabase({ present: true, postgis: true });
    await expect(runLoadCountryGrid({ database, readWheel: neverRead })).rejects.toThrow(
      ALREADY_LOADED_MESSAGE,
    );
    expect(statements).toEqual([
      `SELECT pg_try_advisory_lock_shared(${RUN_LOCK_KEY}) AS acquired`,
      "SELECT (to_regclass('public.country_osm_grid') IS NOT NULL",
      `SELECT pg_advisory_unlock_shared(${RUN_LOCK_KEY})`,
    ]);
  });

  it("refuses while a run holds the run lock", async () => {
    const { database } = fakeDatabase({ present: false, postgis: true, runGoing: true });
    await expect(runLoadCountryGrid({ database, readWheel: neverRead })).rejects.toThrow(
      RUN_GOING_MESSAGE,
    );
  });

  it("refuses while a run is unfinished, but not for an empty checkpoint table", async () => {
    const unfinished = fakeDatabase({
      present: false,
      postgis: true,
      checkpoint_table: true,
      checkpointRow: true,
    });
    await expect(
      runLoadCountryGrid({ database: unfinished.database, readWheel: neverRead }),
    ).rejects.toThrow(UNFINISHED_RUN_MESSAGE);
    const finished = fakeDatabase({ present: false, postgis: true, checkpoint_table: true });
    await expect(
      runLoadCountryGrid({ database: finished.database, readWheel: neverRead }),
    ).rejects.toThrow("the wheel was read");
  });

  it("checks the database before fetching the wheel", async () => {
    const { database } = fakeDatabase({ present: true, postgis: true });
    let fetched = false;
    await expect(
      runLoadCountryGrid({
        database,
        readWheel: async () => {
          fetched = true;
          return Buffer.alloc(0);
        },
      }),
    ).rejects.toThrow(ALREADY_LOADED_MESSAGE);
    expect(fetched).toBe(false);
  });

  it("refuses a wheel with another SHA-256 before touching the table", async () => {
    const { database, statements } = fakeDatabase({ present: false, postgis: true });
    await expect(
      runLoadCountryGrid({ database, readWheel: async () => Buffer.from("not a wheel") }),
    ).rejects.toThrow(/^The file is not the nominatim-db 5\.3\.3 wheel/);
    expect(statements).not.toContain("BEGIN");
  });
});

describe("loadCountryGridExitCode", () => {
  const httpFailure = (status: number) =>
    new Error("Downloading failed", { cause: new HttpStatusError(status) });

  it("takes a 5xx or 429 from PyPI as temporary, and another HTTP error as needing a fix", () => {
    expect(loadCountryGridExitCode(httpFailure(503))).toBe(EXIT_CODES.unavailable);
    expect(loadCountryGridExitCode(httpFailure(429))).toBe(EXIT_CODES.unavailable);
    expect(loadCountryGridExitCode(httpFailure(404))).toBe(EXIT_CODES.failed);
  });

  it("takes a network error in the cause chain as temporary", () => {
    const network = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    const error = new Error("Downloading failed", {
      cause: new TypeError("fetch failed", { cause: network }),
    });
    expect(loadCountryGridExitCode(error)).toBe(EXIT_CODES.unavailable);
  });
});

describe("formatLoadCountryGridSummary", () => {
  it("names the rows, the package and the data date", () => {
    expect(formatLoadCountryGridSummary({ rows: 11811, dataDate: "2024-06-10" })).toBe(
      "Loaded country_osm_grid: 11811 rows from nominatim-db 5.3.3, data as of 2024-06-10.\n",
    );
  });
});

describe("mainLoadCountryGrid", () => {
  it("prints its usage on --help", async () => {
    const { out, io } = capture();
    await mainLoadCountryGrid(["--help"], io);
    expect(out).toEqual({ stdout: LOAD_COUNTRY_GRID_USAGE, stderr: "", exitCode: EXIT_CODES.ok });
  });

  it("exits 2 on invalid flags, pointing to its own --help", async () => {
    const { out, io } = capture();
    await mainLoadCountryGrid([], io);
    expect(out.exitCode).toBe(EXIT_CODES.usage);
    expect(out.stderr).toBe(
      "Error: Missing required flag --db-url\n" +
        "Run osm-transliterator load-country-grid --help to see the usage.\n",
    );
  });

  it("is reached from main as the first argument, and named in the main usage", async () => {
    const { out, io } = capture();
    await main(["load-country-grid", "--help"], io);
    expect(out.stdout).toBe(LOAD_COUNTRY_GRID_USAGE);
    expect(USAGE).toContain("osm-transliterator load-country-grid --db-url <connection-string>");
  });
});
