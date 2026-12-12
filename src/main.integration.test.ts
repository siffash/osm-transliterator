import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkpointTableExists,
  featuresTableOid,
  insertFeatures,
  readAllTags,
  readCheckpointRows,
  resetDatabase,
  SETUP_DATA_DATE,
  type SeedFeature,
  type ThrowawayDatabase,
  throwawayDatabases,
} from "../test/throwaway-db";
import type { Located, Point } from "./adapter/boundaries";
import { createPostgresAdapter, type PostgresAdapter, RUN_LOCK_KEY } from "./adapter/postgres";
import { SUPPORTED_LANGUAGES } from "./core/language-resolver";
import {
  type Transliterate,
  TransliteratorUnavailableError,
  type WriteBatch,
} from "./core/transliteration-engine";
import type { FeatureLocation } from "./index";
import * as pipeline from "./index";
import {
  exitCodeFor,
  formatSummary,
  libraryTransliterateFunction,
  LOCATE_BATCH_SIZE,
  NO_COUNTRY_GRID_WARNING,
  parseFlags,
  RESUMED_NOTE,
  run,
  type RunDeps,
  type RunOptions,
  type RunSummary,
} from "./main";

vi.mock("./index", async importOriginal => {
  const actual = await importOriginal<typeof import("./index")>();
  return { ...actual, planFeature: vi.fn(actual.planFeature) };
});

const actualPlanFeature = vi.mocked(pipeline.planFeature).getMockImplementation() as
  typeof pipeline.planFeature | undefined;
if (!actualPlanFeature) throw new Error("planFeature is not mocked");

const whenPlanned = (id: string, action: () => void) => {
  vi.mocked(pipeline.planFeature).mockImplementation((feature, location, options) => {
    if (`${feature.osmType}${feature.osmId}` === id) action();
    return actualPlanFeature(feature, location, options);
  });
};

const failPlanningOnce = (id: string) => {
  let failed = false;
  whenPlanned(id, () => {
    if (failed) return;
    failed = true;
    throw new Error("killed");
  });
};

const afterSaving = (
  postgres: PostgresAdapter,
  id: string,
  action: () => unknown,
): PostgresAdapter => ({
  ...postgres,
  saveCheckpoint: async (position, flags, inputs, counts) => {
    await postgres.saveCheckpoint(position, flags, inputs, counts);
    if (position && `${position.osmType}${position.osmId}` === id) await action();
  },
});

const databases = throwawayDatabases("osmt_main");

const THIS_DATABASE = "(SELECT oid FROM pg_database WHERE datname = current_database())";
const adapters: PostgresAdapter[] = [];

const postgresFor = (db: ThrowawayDatabase): PostgresAdapter => {
  const adapter = createPostgresAdapter({ dbUrl: db.url });
  adapters.push(adapter);
  return adapter;
};

afterAll(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => undefined);
  await databases.dropAll();
}, 60_000);

const CANADA_EN: FeatureLocation = {
  chain: [{ id: "R100", defaultLanguage: "en" }],
  countryCode: "ca",
};
const SERBIA_SR: FeatureLocation = {
  chain: [{ id: "R200", defaultLanguage: "sr" }],
  countryCode: "rs",
};

const village = (osmId: number, name: string, extra: Record<string, string> = {}): SeedFeature => ({
  osmType: "N",
  osmId,
  tags: { place: "village", name, ...extra },
  point: { lat: osmId, lon: -osmId },
});

const FIVE_VILLAGES = [
  village(1, "Lakeview"),
  village(2, "Oakridge"),
  village(3, "Riverside"),
  village(4, "Pinecrest"),
  village(5, "Fairfield"),
];

type FakeLocatorOptions = {
  locations?: Record<string, FeatureLocation>;
  failWith?: Error;
  withoutCountry?: string[];
  onLocate?: (id: string) => void | Promise<void>;
  withoutCountryEverywhere?: boolean;
  invalid?: string[];
};

const fakeLocator = (features: SeedFeature[], options: FakeLocatorOptions = {}) => {
  const byPoint = new Map(
    features
      .filter(feature => feature.point)
      .map(feature => [
        `${feature.point?.lat},${feature.point?.lon}`,
        `${feature.osmType}${feature.osmId}`,
      ]),
  );
  const calls: string[] = [];
  const batches: number[] = [];
  const sessions = { opened: 0, closed: 0 };
  const locate = async (points: readonly Point[]): Promise<Located[]> => {
    batches.push(points.length);
    const found: Located[] = [];
    for (const { lat, lon } of points) {
      const id = byPoint.get(`${lat},${lon}`) ?? `unknown point ${lat},${lon}`;
      calls.push(id);
      await options.onLocate?.(id);
      if (options.failWith !== undefined) throw options.failWith;
      found.push({
        location: options.locations?.[id] ?? CANADA_EN,
        withoutCountry:
          options.withoutCountryEverywhere === true ||
          (options.withoutCountry?.includes(id) ?? false),
      });
    }
    return found;
  };
  return {
    calls,
    batches,
    sessions,
    openLocator: async () => {
      sessions.opened++;
      return {
        invalid: options.invalid ?? [],
        locate,
        close: async () => {
          sessions.closed++;
        },
      };
    },
  };
};

type FakeLocator = ReturnType<typeof fakeLocator>;

const INSTALLED_PACKAGES = ["osm-transliterator@1.0.0", "transliterate-any-to-any@1.4.61"];

const MARKERS = ["name:de:x-translit", "name:lt:x-translit", "name:ru:x-translit"];

const runOptions = (extra: Partial<RunOptions> = {}): RunOptions => ({
  includePoi: false,
  targetLangs: ["de", "lt", "ru"],
  batchSize: 2,
  concurrency: 1,
  ...extra,
});

const parsedOptions = (...args: string[]): RunOptions => {
  const parsed = parseFlags(["--db-url", "unused", ...args]);
  if (parsed.help || parsed.version) throw new Error("unexpected --help or --version");
  return parsed.options;
};

const depsFor = (
  postgres: PostgresAdapter,
  locator: Pick<FakeLocator, "openLocator">,
  overrides: Partial<RunDeps> = {},
): RunDeps & { warnings: string[] } => {
  const warnings: string[] = [];
  return {
    postgres: { ...postgres, openLocator: locator.openLocator },
    installedPackages: INSTALLED_PACKAGES,
    getTransliterate: () => libraryTransliterateFunction,
    warn: line => warnings.push(line),
    warnings,
    cores: 16,
    ...overrides,
  };
};

const rejection = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the run to reject");
};

const failingWriteOnCall = (postgres: PostgresAdapter, failOnCall: number): PostgresAdapter => {
  let calls = 0;
  return {
    ...postgres,
    write: async batch => {
      calls++;
      if (calls === failOnCall) {
        throw new Error(`Writing names to ${batch.entries.length} features: connection lost`);
      }
      return postgres.write(batch);
    },
  };
};

const totalOf = (summary: RunSummary) =>
  Object.values(summary.totals).reduce((sum, count) => sum + count, 0);

describe("run", () => {
  let db: ThrowawayDatabase;
  let postgres: PostgresAdapter;

  beforeAll(async () => {
    db = await databases.create("run");
    postgres = postgresFor(db);
  }, 60_000);

  beforeEach(async () => {
    await resetDatabase(db.client);
    vi.mocked(pipeline.planFeature).mockClear();
    vi.mocked(pipeline.planFeature).mockImplementation(actualPlanFeature);
  });

  const seed = (features: SeedFeature[]) => insertFeatures(db.client, features);

  const createCountryGrid = async (): Promise<void> => {
    await db.client.query(
      `CREATE TABLE country_osm_grid (country_code varchar(2), area double precision, geometry geometry)`,
    );
  };

  const countryGridOid = async (): Promise<number> => {
    const { rows } = await db.client.query<{ oid: string }>(
      `SELECT 'country_osm_grid'::regclass::oid AS oid`,
    );
    return Number(rows[0].oid);
  };

  const setDataDate = async (value: string): Promise<void> => {
    await db.client.query(
      `UPDATE osm2pgsql_properties SET value = $1 WHERE property = 'current_timestamp'`,
      [value],
    );
  };

  const killAfterSecondFeature = async (options: RunOptions) => {
    failPlanningOnce("N4");
    const error = await rejection(run(options, depsFor(postgres, fakeLocator(FIVE_VILLAGES))));
    expect(error.message).toBe("N4: killed");
    expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);
  };

  describe("on startup", () => {
    it("leaves all names untouched when the initial checkpoint cannot be saved", async () => {
      await seed(FIVE_VILLAGES);
      const before = await readAllTags(db.client);
      const failing = {
        ...postgres,
        saveCheckpoint: async () => {
          throw new Error("checkpoint write failed");
        },
      };
      await expect(run(runOptions(), depsFor(failing, fakeLocator(FIVE_VILLAGES)))).rejects.toThrow(
        "checkpoint write failed",
      );
      expect(await readAllTags(db.client)).toEqual(before);
      expect(await postgres.readCheckpoint()).toBeUndefined();
    });

    it("creates a missing checkpoint table and starts from the beginning", async () => {
      await seed(FIVE_VILLAGES);
      expect(await checkpointTableExists(db.client)).toBe(false);
      const locator = fakeLocator(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, locator));
      expect(await checkpointTableExists(db.client)).toBe(true);
      expect(locator.calls).toEqual(["N1", "N2", "N3", "N4", "N5"]);
      expect(summary.resumed).toBe(false);
      expect(await readCheckpointRows(db.client)).toEqual([]);
    });
  });

  describe("resuming", () => {
    it("picks up right after the saved position after a killed run", async () => {
      await seed(FIVE_VILLAGES);
      const killed = failingWriteOnCall(postgres, 2);
      const error = await rejection(run(runOptions(), depsFor(killed, fakeLocator(FIVE_VILLAGES))));
      expect(error.message).toBe("Writing names to 2 features: connection lost");
      expect(await readCheckpointRows(db.client)).toEqual([
        {
          position: "N2",
          flags: { includePoi: false, targetLangs: ["de", "lt", "ru"] },
        },
      ]);

      const locator = fakeLocator(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, locator));
      expect(locator.calls).toEqual(["N3", "N4", "N5"]);
      expect(summary.resumed).toBe(true);
      expect(await readCheckpointRows(db.client)).toEqual([]);
      const tags = await readAllTags(db.client);
      for (const id of ["N1", "N2", "N3", "N4", "N5"]) {
        expect(Object.keys(tags[id])).toEqual(expect.arrayContaining(MARKERS));
      }
    });

    it.each([
      [
        "--target-langs",
        runOptions({ targetLangs: ["de", "lt"] }),
        runOptions({ targetLangs: ["de", "ru"] }),
        "no --include-poi, --target-langs de,lt",
        "no --include-poi, --target-langs de,ru",
      ],
      [
        "--target-langs left out",
        runOptions({ targetLangs: ["de", "lt"] }),
        runOptions({ targetLangs: undefined }),
        "no --include-poi, --target-langs de,lt",
        "no --include-poi, no --target-langs (all 52)",
      ],
      [
        "--include-poi",
        runOptions(),
        runOptions({ includePoi: true }),
        "no --include-poi, --target-langs de,lt,ru",
        "--include-poi, --target-langs de,lt,ru",
      ],
    ])("refuses to resume when %s differs", async (_, first, second, saved, current) => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(first);
      const savedRow = await readCheckpointRows(db.client);

      const locator = fakeLocator(FIVE_VILLAGES);
      const error = await rejection(run(second, depsFor(postgres, locator)));
      expect(error.message).toContain("osm_transliterator_checkpoint (at N2)");
      expect(error.message).toMatch(/different flags/);
      expect(exitCodeFor(error)).toBe(2);
      expect(error.message).toMatch(/rerun with the original flags/);
      expect(error.message).toMatch(/delete the checkpoint row/);
      expect(error.message.split("\n")).toEqual(
        expect.arrayContaining([`  Saved:    ${saved}`, `  This run: ${current}`]),
      );
      expect(locator.calls).toEqual([]);
      expect(await readCheckpointRows(db.client)).toEqual(savedRow);
    });

    it("reports a mismatch, not a crash, for a stored --target-langs that is not a list", async () => {
      await seed(FIVE_VILLAGES);
      await postgres.createCheckpointTable();
      await db.client.query(
        `INSERT INTO osm_transliterator_checkpoint (osm_type, osm_id, flags, inputs, counts)
         VALUES ('N', 2, '{"includePoi": false, "targetLangs": "de,lt,ru"}', '{}', '{}')`,
      );
      const locator = fakeLocator(FIVE_VILLAGES);
      const error = await rejection(run(runOptions(), depsFor(postgres, locator)));
      expect(error.message).toMatch(/different flags/);
      expect(error.message).toContain('--target-langs "de,lt,ru"');
      expect(locator.calls).toEqual([]);
    });

    it("resumes from a stored row whose flags and inputs match", async () => {
      await seed(FIVE_VILLAGES);
      await postgres.createCheckpointTable();
      await db.client.query(
        `INSERT INTO osm_transliterator_checkpoint (osm_type, osm_id, flags, inputs, counts)
         VALUES ('N', 3, '{"targetLangs": ["de", "lt", "ru"], "includePoi": false}', $1, $2)`,
        [
          {
            packages: [...INSTALLED_PACKAGES].reverse(),
            featuresTable: await featuresTableOid(db.client),
            dataDate: SETUP_DATA_DATE,
            countryGrid: null,
          },
          {
            processed: 3,
            totals: { de: 3, lt: 2 },
            skips: { wholeFeature: 1, validation: 2, emptyResult: 3, transliterationError: 4 },
            transliterationErrorsByPair: { "en->ru": 4 },
            ignoredEntries: { country: 1 },
          },
        ],
      );
      const locator = fakeLocator(FIVE_VILLAGES, { withoutCountry: ["N4", "N5"] });
      const summary = await run(runOptions(), depsFor(postgres, locator));
      expect(summary.resumed).toBe(true);
      expect(locator.calls).toEqual(["N4", "N5"]);
      expect(summary).toMatchObject({
        processed: 5,
        totals: { de: 5, lt: 4, ru: 2 },
        skips: { wholeFeature: 1, validation: 2, emptyResult: 3, transliterationError: 4 },
        transliterationErrorsByPair: { "en->ru": 4 },
        ignoredEntries: { country: 3 },
      });
    });

    it("resumes with --target-langs en,fr after a run with fr,en", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(parsedOptions("--target-langs", "fr,en", "--batch-size", "2"));
      expect(await readCheckpointRows(db.client)).toMatchObject([
        { flags: { targetLangs: ["en", "fr"] } },
      ]);
      const locator = fakeLocator(FIVE_VILLAGES);
      const summary = await run(
        parsedOptions("--target-langs", "en,fr", "--batch-size", "2"),
        depsFor(postgres, locator),
      );
      expect(summary.resumed).toBe(true);
      expect(locator.calls).toEqual(["N3", "N4", "N5"]);
    });

    it("resumes with a different --batch-size and --concurrency", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(parsedOptions("--batch-size", "2", "--concurrency", "1"));
      const locator = fakeLocator(FIVE_VILLAGES);
      const concurrencies: number[] = [];
      const summary = await run(
        parsedOptions("--batch-size", "3", "--concurrency", "4"),
        depsFor(postgres, locator, {
          getTransliterate: concurrency => {
            concurrencies.push(concurrency);
            return libraryTransliterateFunction;
          },
        }),
      );
      expect(summary.resumed).toBe(true);
      expect(locator.calls).toEqual(["N3", "N4", "N5"]);
      expect(concurrencies).toEqual([4]);
    });

    it("resumes with a --target-langs naming all 52 after a run without it", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(parsedOptions("--batch-size", "2"));
      const locator = fakeLocator(FIVE_VILLAGES);
      const summary = await run(
        parsedOptions(
          "--batch-size",
          "2",
          "--target-langs",
          [...SUPPORTED_LANGUAGES].reverse().join(","),
        ),
        depsFor(postgres, locator),
      );
      expect(summary.resumed).toBe(true);
      expect(locator.calls).toEqual(["N3", "N4", "N5"]);
    });

    it("reports a resumed run as resumed and a fresh run as not", async () => {
      await seed(FIVE_VILLAGES);
      const fresh = await run(runOptions(), depsFor(postgres, fakeLocator(FIVE_VILLAGES)));
      expect(fresh.resumed).toBe(false);
      expect(formatSummary(fresh)).not.toContain(RESUMED_NOTE);
      expect(formatSummary(fresh)).toMatch(/^Features processed: 5\nNames filled per language:/);

      await resetDatabase(db.client);
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const resumed = await run(runOptions(), depsFor(postgres, fakeLocator(FIVE_VILLAGES)));
      expect(resumed.resumed).toBe(true);
      expect(formatSummary(resumed).split("\n")[0]).toBe(RESUMED_NOTE);
    });
  });

  describe("setup checks before the first feature", () => {
    const refusedBeforeAnyFeature = async (
      locator: FakeLocator,
      deps: Partial<RunDeps> = {},
    ): Promise<Error> => {
      const error = await rejection(run(runOptions(), depsFor(postgres, locator, deps)));
      expect(locator.calls).toEqual([]);
      expect(await checkpointTableExists(db.client)).toBe(false);
      expect(exitCodeFor(error)).toBe(1);
      return error;
    };

    it("stops when there is no osm2pgsql_properties table", async () => {
      await seed(FIVE_VILLAGES);
      await db.client.query("DROP TABLE osm2pgsql_properties");
      const error = await refusedBeforeAnyFeature(fakeLocator(FIVE_VILLAGES));
      expect(error.message).toMatch(/^This database has no osm2pgsql_properties table/);
      expect(error.message).toMatch(/osm2pgsql 1\.9 or later/);
    });

    it.each([
      ["no current_timestamp row", "DELETE FROM osm2pgsql_properties", "no such row"],
      [
        "a current_timestamp that is not a date",
        "UPDATE osm2pgsql_properties SET value = '' WHERE property = 'current_timestamp'",
        '""',
      ],
    ])("stops on %s in osm2pgsql_properties", async (_, statement, shown) => {
      await seed(FIVE_VILLAGES);
      await db.client.query(statement);
      const error = await refusedBeforeAnyFeature(fakeLocator(FIVE_VILLAGES));
      expect(error.message).toContain(
        `osm2pgsql_properties has no usable current_timestamp (${shown})`,
      );
    });

    it("stops when there is no features table", async () => {
      await db.client.query("DROP TABLE features");
      const error = await refusedBeforeAnyFeature(fakeLocator([]));
      expect(error.message).toMatch(/^This database has no features table/);
    });

    it("builds the boundary index once features is held, and closes it when the run ends", async () => {
      await seed(FIVE_VILLAGES);
      const locator = fakeLocator(FIVE_VILLAGES);
      const order: string[] = [];
      const lockRun: PostgresAdapter["lockRun"] = async () => {
        const lock = await postgres.lockRun();
        if (!lock.acquired) return lock;
        return {
          ...lock,
          holdFeatures: async () => {
            await lock.holdFeatures();
            order.push("hold");
          },
        };
      };
      const deps = depsFor({ ...postgres, lockRun }, locator);
      const openLocator = deps.postgres.openLocator;
      deps.postgres = {
        ...deps.postgres,
        openLocator: async () => {
          order.push("open");
          return openLocator();
        },
      };
      await run(runOptions(), deps);
      expect(order).toEqual(["hold", "open"]);
      expect(locator.sessions).toEqual({ opened: 1, closed: 1 });
      expect(locator.calls).toEqual(["N1", "N2", "N3", "N4", "N5"]);
    });

    it("closes the boundary index when the run fails", async () => {
      await seed(FIVE_VILLAGES);
      const locator = fakeLocator(FIVE_VILLAGES);
      await rejection(run(runOptions(), depsFor(failingWriteOnCall(postgres, 1), locator)));
      expect(locator.sessions).toEqual({ opened: 1, closed: 1 });
    });

    it("builds no boundary index when a setup check stops the run", async () => {
      await db.client.query("DROP TABLE osm2pgsql_properties");
      const locator = fakeLocator(FIVE_VILLAGES);
      await rejection(run(runOptions(), depsFor(postgres, locator)));
      expect(locator.sessions.opened).toBe(0);
    });

    it("warns once about boundaries whose shape is invalid, listing the first 20", async () => {
      await seed(FIVE_VILLAGES);
      await createCountryGrid();
      const invalid = Array.from({ length: 23 }, (_, index) => `R${index + 1}`);
      const deps = depsFor(postgres, fakeLocator(FIVE_VILLAGES, { invalid }));
      await run(runOptions(), deps);
      expect(deps.warnings).toEqual([
        "Boundaries left out of the region lookup, as their shape in features is invalid: " +
          `${invalid.slice(0, 20).join(", ")} and 3 more`,
      ]);
    });

    it("names a single invalid boundary without a count, and warns about nothing when all are valid", async () => {
      await seed(FIVE_VILLAGES);
      await createCountryGrid();
      const deps = depsFor(postgres, fakeLocator(FIVE_VILLAGES, { invalid: ["W7"] }));
      await run(runOptions(), deps);
      expect(deps.warnings).toEqual([
        "Boundaries left out of the region lookup, as their shape in features is invalid: W7",
      ]);
      const clean = depsFor(postgres, fakeLocator(FIVE_VILLAGES));
      await resetDatabase(db.client);
      await seed(FIVE_VILLAGES);
      await createCountryGrid();
      await run(runOptions(), clean);
      expect(clean.warnings).toEqual([]);
    });

    it("warns once, before the first feature, when the database has no country_osm_grid", async () => {
      await seed(FIVE_VILLAGES);
      const deps = depsFor(postgres, fakeLocator(FIVE_VILLAGES, { invalid: ["R9"] }));
      whenPlanned("N1", () => expect(deps.warnings).toHaveLength(2));
      await run(runOptions(), deps);
      expect(deps.warnings).toEqual([
        NO_COUNTRY_GRID_WARNING,
        "Boundaries left out of the region lookup, as their shape in features is invalid: R9",
      ]);
      expect(NO_COUNTRY_GRID_WARNING).toBe(
        "This database has no country_osm_grid table, so a feature outside every complete country " +
          "boundary in features gets no country. Load it with osm-transliterator load-country-grid " +
          "(README, Setup step 3).",
      );
    });
  });

  describe("inputs saved with the checkpoint", () => {
    const refusedResume = async (
      locator: FakeLocator,
      deps: Partial<RunDeps> = {},
    ): Promise<Error> => {
      const savedRow = await readCheckpointRows(db.client);
      const error = await rejection(run(runOptions(), depsFor(postgres, locator, deps)));
      expect(error.message).toMatch(
        /^The saved checkpoint in osm_transliterator_checkpoint \(at N2\) was made with different inputs:\n/,
      );
      expect(error.message).toMatch(
        /\nNames already written are never replaced, so going on would mix names made from different inputs\. Either put the saved inputs back and rerun the same command to resume, or start over: delete the checkpoint row \(DELETE FROM osm_transliterator_checkpoint;\) and run again on a fresh import of features\.$/,
      );
      expect(exitCodeFor(error)).toBe(1);
      expect(locator.calls).toEqual([]);
      expect(await readCheckpointRows(db.client)).toEqual(savedRow);
      return error;
    };

    it("saves the data date, the features table and the installed packages", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const { rows } = await db.client.query(`SELECT inputs FROM osm_transliterator_checkpoint`);
      expect(rows[0].inputs).toStrictEqual({
        dataDate: SETUP_DATA_DATE,
        featuresTable: await featuresTableOid(db.client),
        countryGrid: null,
        packages: INSTALLED_PACKAGES,
      });
    });

    it("records the OID of country_osm_grid when the database has one", async () => {
      await seed(FIVE_VILLAGES);
      await createCountryGrid();
      await killAfterSecondFeature(runOptions());
      const { rows } = await db.client.query(`SELECT inputs FROM osm_transliterator_checkpoint`);
      expect(rows[0].inputs.countryGrid).toBe(await countryGridOid());
    });

    it.each<[string, () => Promise<void>, () => Promise<void>, string]>([
      [
        "country_osm_grid was loaded",
        async () => undefined,
        async () => createCountryGrid(),
        "country_osm_grid: there was none, now there is one",
      ],
      [
        "country_osm_grid was dropped",
        async () => createCountryGrid(),
        async () => {
          await db.client.query("DROP TABLE country_osm_grid");
        },
        "country_osm_grid: there was one, now there is none",
      ],
      [
        "country_osm_grid was loaded again",
        async () => createCountryGrid(),
        async () => {
          await db.client.query("DROP TABLE country_osm_grid");
          await createCountryGrid();
        },
        "country_osm_grid is not the same table any more: it was loaded again",
      ],
    ])("refuses to resume after %s", async (_, before, after, change) => {
      await seed(FIVE_VILLAGES);
      await before();
      await killAfterSecondFeature(runOptions());
      await after();
      const error = await refusedResume(fakeLocator(FIVE_VILLAGES));
      expect(error.message).toContain(
        `was made with different inputs:\n  ${change}\nNames already written`,
      );
    });

    it("refuses to resume after a package changed", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const error = await refusedResume(fakeLocator(FIVE_VILLAGES), {
        installedPackages: [
          "@scope/new@1.0.0",
          "osm-transliterator@1.0.0",
          "transliterate-any-to-any@1.4.62",
        ],
      });
      expect(error.message).toContain(
        "was made with different inputs:\n" +
          "  package @scope/new: was not installed, now 1.0.0\n" +
          "  package transliterate-any-to-any: was 1.4.61, now 1.4.62\n" +
          "Names already written",
      );
    });

    it("names a package that is gone, and lists every installed version of one package", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const error = await refusedResume(fakeLocator(FIVE_VILLAGES), {
        installedPackages: ["osm-transliterator@1.0.0", "pinyin-pro@3.29.4", "pinyin-pro@3.30.0"],
      });
      expect(error.message).toContain(
        "was made with different inputs:\n" +
          "  package pinyin-pro: was not installed, now 3.29.4 and 3.30.0\n" +
          "  package transliterate-any-to-any: was 1.4.61, now not installed\n" +
          "Names already written",
      );
    });

    it("refuses to resume after features was re-imported", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      await db.client.query(
        `ALTER TABLE features RENAME TO features_before;
         CREATE TABLE features (LIKE features_before INCLUDING ALL);
         INSERT INTO features SELECT * FROM features_before;
         DROP TABLE features_before;`,
      );
      const error = await refusedResume(fakeLocator(FIVE_VILLAGES));
      expect(error.message).toContain(
        "\n  features is not the same table any more: it was re-imported, or restored from a backup\n",
      );
    });

    it("refuses to resume after features moved to a newer extract", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      await setDataDate("2026-12-06T08:00:00+00:00");
      const error = await refusedResume(fakeLocator(FIVE_VILLAGES));
      expect(error.message).toContain(
        "\n  data date of features: was 2026-12-04T21:19:52Z, now 2026-12-06T08:00:00Z\n",
      );
    });

    it.each([
      ["inputs that are not an object", `inputs = '[]'`],
      ["counts it cannot read", `counts = counts || '{"processed": -1}'`],
      ["counts without a skip count", `counts = counts #- '{skips,validation}'`],
    ])("refuses to resume from a row with %s", async (_, set) => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      await db.client.query(`UPDATE osm_transliterator_checkpoint SET ${set}`);
      const savedRow = await readCheckpointRows(db.client);
      const locator = fakeLocator(FIVE_VILLAGES);
      const error = await rejection(run(runOptions(), depsFor(postgres, locator)));
      expect(exitCodeFor(error)).toBe(1);
      expect(locator.sessions.opened).toBe(0);
      expect(await readCheckpointRows(db.client)).toEqual(savedRow);
      expect(error.message).toBe(
        "The saved checkpoint in osm_transliterator_checkpoint (at N2) has inputs or counts that cannot be read, " +
          "so the run cannot resume from it. Delete the checkpoint row " +
          "(DELETE FROM osm_transliterator_checkpoint;) and run again on a fresh import of features.",
      );
    });

    it("stops at the next checkpoint when the data date changes during the run, and resumes once it is back", async () => {
      await seed(FIVE_VILLAGES);
      const changed = afterSaving(postgres, "N2", () => setDataDate("2026-12-05T03:00:00Z"));
      const error = await rejection(
        run(runOptions(), depsFor(changed, fakeLocator(FIVE_VILLAGES))),
      );
      expect(error.message).toMatch(
        /^The inputs changed during the run \(the checkpoint stays at its last saved position\):\n {2}data date of features: was 2026-12-04T21:19:52Z, now 2026-12-05T03:00:00Z\nNames already written/,
      );
      expect(exitCodeFor(error)).toBe(1);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);

      await setDataDate(SETUP_DATA_DATE);
      const locator = fakeLocator(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, locator));
      expect(summary.resumed).toBe(true);
      expect(locator.calls).toEqual(["N3", "N4", "N5"]);
    });

    it("stops at the next checkpoint when country_osm_grid is loaded during the run", async () => {
      await seed(FIVE_VILLAGES);
      const changed = afterSaving(postgres, "N2", () => createCountryGrid());
      const error = await rejection(
        run(runOptions(), depsFor(changed, fakeLocator(FIVE_VILLAGES))),
      );
      expect(error.message).toContain("\n  country_osm_grid: there was none, now there is one\n");
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);
    });

    it("does not delete the checkpoint when the data changed after the last one", async () => {
      await seed(FIVE_VILLAGES);
      const changed = afterSaving(postgres, "N4", () => setDataDate("2026-12-05T03:00:00Z"));
      await rejection(run(runOptions(), depsFor(changed, fakeLocator(FIVE_VILLAGES))));
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N4" }]);
    });
  });

  describe("one run per database", () => {
    it("refuses to start while another run holds the lock, naming its backend pid", async () => {
      await seed(FIVE_VILLAGES);
      const other = new pg.Client({ connectionString: db.url });
      await other.connect();
      try {
        await other.query(`SELECT pg_advisory_lock($1::bigint)`, [String(RUN_LOCK_KEY)]);
        const { rows } = await other.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
        const locator = fakeLocator(FIVE_VILLAGES);
        const error = await rejection(run(runOptions(), depsFor(postgres, locator)));
        expect(error.message).toBe(
          `Another osm-transliterator run, export or country grid load is already working on this database (PostgreSQL backend pid ${rows[0].pid}). ` +
            "A run needs the database to itself, and an export cannot start while a run is going: " +
            "wait for it to finish, or stop it, then rerun.",
        );
        expect(exitCodeFor(error)).toBe(1);
        expect(locator.calls).toEqual([]);
        expect(await checkpointTableExists(db.client)).toBe(false);
      } finally {
        await other.end();
      }
      const summary = await run(runOptions(), depsFor(postgres, fakeLocator(FIVE_VILLAGES)));
      expect(summary.resumed).toBe(false);
    });

    it("refuses to start while an export holds the lock", async () => {
      await seed(FIVE_VILLAGES);
      const exporting = await postgres.lockExport();
      expect(exporting.acquired).toBe(true);
      try {
        const locator = fakeLocator(FIVE_VILLAGES);
        const error = await rejection(run(runOptions(), depsFor(postgres, locator)));
        expect(error.message).toMatch(
          /^Another osm-transliterator run, export or country grid load is already working on this database \(PostgreSQL backend pid \d+\)\./,
        );
        expect(locator.calls).toEqual([]);
      } finally {
        if (exporting.acquired) await exporting.release();
      }
      const summary = await run(runOptions(), depsFor(postgres, fakeLocator(FIVE_VILLAGES)));
      expect(summary.resumed).toBe(false);
    });

    it("releases both locks after a failed run, so the rerun can resume", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const { rows } = await db.client.query(
        `SELECT locktype, mode FROM pg_locks
          WHERE database = ${THIS_DATABASE} AND pid <> pg_backend_pid()
            AND (locktype = 'advisory' OR relation = 'features'::regclass)`,
      );
      expect(rows).toEqual([]);
      const locator = fakeLocator(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, locator));
      expect(summary.resumed).toBe(true);
      expect(locator.calls).toEqual(["N3", "N4", "N5"]);
    });

    const killLock = () =>
      db.client.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks
          WHERE locktype = 'advisory' AND granted AND database = ${THIS_DATABASE}`,
      );

    it("stops at its next write when the lock's connection is lost (exit 3)", async () => {
      await seed(FIVE_VILLAGES);
      const locator = fakeLocator(FIVE_VILLAGES);
      const error = await rejection(
        run(runOptions(), depsFor(afterSaving(postgres, "N2", killLock), locator)),
      );
      expect(error.message).toMatch(/^Writing names to 2 features: /);
      expect(exitCodeFor(error)).toBe(3);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);
    });

    it("stops at the next confirmation when the lock's connection is lost and nothing was written since", async () => {
      await seed(FIVE_VILLAGES);
      const error = await rejection(
        run(
          runOptions(),
          depsFor(afterSaving(postgres, "N2", killLock), fakeLocator(FIVE_VILLAGES), {
            getTransliterate: () => async texts => texts.map(() => ""),
          }),
        ),
      );
      expect(error.message).toMatch(/^Lost the database connection that holds the run lock: /);
      expect(exitCodeFor(error)).toBe(3);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);
    });
  });

  describe("only this run writes to features", () => {
    const otherSessions: pg.Client[] = [];

    const otherSession = async (): Promise<{ client: pg.Client; pid: number }> => {
      const client = new pg.Client({ connectionString: db.url });
      await client.connect();
      otherSessions.push(client);
      const { rows } = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
      return { client, pid: rows[0].pid };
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

    afterEach(async () => {
      for (const client of otherSessions.splice(0)) await client.end().catch(() => undefined);
    });

    it("refuses to start while another session has an unfinished write to features", async () => {
      await seed(FIVE_VILLAGES);
      const { client, pid } = await otherSession();
      await client.query(`BEGIN; UPDATE features SET tags = tags WHERE osm_id = 5`);
      const locator = fakeLocator(FIVE_VILLAGES);
      const error = await rejection(run(runOptions(), depsFor(postgres, locator)));
      await client.query("ROLLBACK");
      expect(error.message).toMatch(/^Another session is writing to features/);
      expect(error.message).toContain(`\n  pid ${pid} (`);
      expect(exitCodeFor(error)).toBe(1);
      expect(locator.calls).toEqual([]);
      expect(await checkpointTableExists(db.client)).toBe(false);
    });

    it("holds another session's write back, stops at its own next write, and resumes once that session is done", async () => {
      await seed(FIVE_VILLAGES);
      const { client, pid } = await otherSession();
      let otherWrite: Promise<unknown> | undefined;
      const writing = afterSaving(postgres, "N2", async () => {
        otherWrite = client.query(
          `UPDATE features SET tags = tags || '{"name:de": "Fairfield-Ost"}' WHERE osm_id = 5`,
        );
        await waitUntilWaiting(pid);
      });
      const error = await rejection(
        run(runOptions(), depsFor(writing, fakeLocator(FIVE_VILLAGES))),
      );
      expect(error.message).toMatch(/^Another session is writing to features/);
      expect(error.message).toContain(`\n  pid ${pid} (`);
      expect(error.message).toContain("RowExclusiveLock, waiting): UPDATE features SET tags");
      expect(exitCodeFor(error)).toBe(1);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);
      await otherWrite;
      const before = await readAllTags(db.client);
      expect(Object.keys(before.N3).filter(key => key.startsWith("name:"))).toEqual([]);
      expect(before.N5["name:de"]).toBe("Fairfield-Ost");

      const summary = await run(runOptions(), depsFor(postgres, fakeLocator(FIVE_VILLAGES)));
      expect(summary.resumed).toBe(true);
      const after = await readAllTags(db.client);
      expect(after.N5["name:de"]).toBe("Fairfield-Ost");
      expect(after.N5["name:de:x-translit"]).toBeUndefined();
      expect(Object.keys(after.N3)).toEqual(expect.arrayContaining(MARKERS));
    });
  });

  describe("failures", () => {
    it("stops when finding the boundaries fails, naming the features it was finding them for", async () => {
      await seed(FIVE_VILLAGES);
      const failing = fakeLocator(FIVE_VILLAGES, { failWith: new Error("out of memory") });
      const error = await rejection(run(runOptions(), depsFor(postgres, failing)));
      expect(error.message).toBe("Finding the boundaries of N1 to N5: out of memory");
      expect(exitCodeFor(error)).toBe(1);
      expect(vi.mocked(pipeline.planFeature)).not.toHaveBeenCalled();
      expect(await postgres.readCheckpoint()).toMatchObject({
        position: null,
        counts: { processed: 0 },
      });
    });

    it("gives exit code 3 when the locator's connection is lost", async () => {
      await seed(FIVE_VILLAGES);
      const failing = fakeLocator(FIVE_VILLAGES, {
        failWith: new Error("Connection terminated unexpectedly"),
      });
      const error = await rejection(run(runOptions(), depsFor(postgres, failing)));
      expect(error.message).toBe(
        "Finding the boundaries of N1 to N5: Connection terminated unexpectedly",
      );
      expect(exitCodeFor(error)).toBe(3);
    });

    it("names a single feature when the failing batch holds only one", async () => {
      const one = [village(1, "Lakeview")];
      await seed(one);
      const failing = fakeLocator(one, { failWith: new Error("boom") });
      const error = await rejection(run(runOptions(), depsFor(postgres, failing)));
      expect(error.message).toBe("Finding the boundaries of N1: boom");
    });

    it("stops when planFeature throws, naming the feature", async () => {
      await seed(FIVE_VILLAGES);
      vi.mocked(pipeline.planFeature).mockImplementationOnce(() => {
        throw new Error("broken feature");
      });
      const error = await rejection(
        run(runOptions(), depsFor(postgres, fakeLocator(FIVE_VILLAGES))),
      );
      expect(error.message).toBe("N1: broken feature");
    });

    it("skips and counts a text that fails for one language pair, and finishes cleanly", async () => {
      const features = [village(1, "Lakeview"), village(2, "Oakridge"), village(3, "Riverside")];
      await seed(features);
      const transliterate: Transliterate = async (texts, options) => {
        if (options.to === "lt" && texts.includes("Oakridge")) {
          throw new Error("library bug on Oakridge");
        }
        return libraryTransliterateFunction(texts, options);
      };
      const deps = depsFor(postgres, fakeLocator(features), {
        getTransliterate: () => transliterate,
      });
      const summary = await run(runOptions(), deps);

      expect(await readCheckpointRows(db.client)).toEqual([]);
      const tags = await readAllTags(db.client);
      expect(Object.keys(tags.N2)).toEqual(
        expect.arrayContaining(["name:de:x-translit", "name:ru:x-translit"]),
      );
      expect(tags.N2["name:lt:x-translit"]).toBeUndefined();
      for (const id of ["N1", "N3"]) {
        expect(Object.keys(tags[id])).toEqual(expect.arrayContaining(MARKERS));
      }
      expect(summary.skips.transliterationError).toBe(1);
      expect(summary.transliterationErrorsByPair).toEqual({ "en->lt": 1 });
      expect(summary.totals).toEqual({ de: 3, lt: 2, ru: 3 });
      expect(formatSummary(summary)).toContain(
        "Failed transliterations per language pair:\n  en->lt: 1\n",
      );
      expect(formatSummary(summary)).toContain("  names whose transliteration failed: 1\n");
      expect(
        deps.warnings.some(
          line => line.includes("en->lt") && line.includes("N2") && line.includes("Oakridge"),
        ),
      ).toBe(true);

      await resetDatabase(db.client);
      await seed(features);
      const clean = await run(runOptions(), depsFor(postgres, fakeLocator(features)));
      expect(clean.transliterationErrorsByPair).toEqual({});
      expect(formatSummary(clean)).not.toContain("per language pair");
    });

    it("stops on a failed worker pool and resumes with a working transliterate", async () => {
      await seed(FIVE_VILLAGES);
      let broken = false;
      const unavailable = new TransliteratorUnavailableError("a transliteration worker failed");
      const transliterate: Transliterate = async (texts, options) => {
        if (broken) throw unavailable;
        return libraryTransliterateFunction(texts, options);
      };
      const breaking = afterSaving(postgres, "N2", () => {
        broken = true;
      });
      const error = await rejection(
        run(
          runOptions(),
          depsFor(breaking, fakeLocator(FIVE_VILLAGES), {
            getTransliterate: () => transliterate,
          }),
        ),
      );
      expect(error).toBe(unavailable);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);

      const restart = fakeLocator(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, restart));
      expect(restart.calls).toEqual(["N3", "N4", "N5"]);
      expect(summary.resumed).toBe(true);
      expect(await readCheckpointRows(db.client)).toEqual([]);
    });
  });

  describe("counting", () => {
    it("counts whole-feature skips in the loop and passes on the engine's skip counts", async () => {
      const features = [
        village(1, "Lakeview"),
        village(2, "123"),
        village(3, "Oakridge"),
        village(4, "456"),
      ];
      await seed(features);
      const nowhere: FeatureLocation = { chain: [] };
      const transliterate: Transliterate = async (texts, options) =>
        options.to === "ru"
          ? texts.map(text => (text === "Oakridge" ? " " : text))
          : libraryTransliterateFunction(texts, options);
      const writes: WriteBatch[] = [];
      const recording: PostgresAdapter = {
        ...postgres,
        write: async batch => {
          writes.push(batch);
          return postgres.write(batch);
        },
      };
      const summary = await run(
        runOptions(),
        depsFor(recording, fakeLocator(features, { locations: { N2: nowhere, N4: nowhere } }), {
          getTransliterate: () => transliterate,
        }),
      );
      expect(summary.skips).toEqual({
        wholeFeature: 2,
        validation: 0,
        emptyResult: 1,
        transliterationError: 0,
      });
      expect(formatSummary(summary)).toContain("  features with no usable source name: 2\n");
      expect(formatSummary(summary)).toContain(
        "  names whose transliteration came back empty: 1\n",
      );
      const written = new Set(
        writes.flatMap(batch => batch.entries.map(e => `${e.osmType}${e.osmId}`)),
      );
      expect(written.has("N2")).toBe(false);
      expect(written.has("N4")).toBe(false);
      const tags = await readAllTags(db.client);
      expect(tags.N3["name:ru:x-translit"]).toBeUndefined();
      expect(tags.N1["name:ru:x-translit"]).toBeDefined();
    });
  });

  describe("counts saved with the checkpoint", () => {
    const features = [
      village(1, "Lakeview"),
      village(2, "123"),
      village(3, "Oakridge"),
      village(4, "456"),
      village(5, "Fairfield"),
    ];
    const nowhere: FeatureLocation = { chain: [] };
    const locatorFor = (options: FakeLocatorOptions = {}) =>
      fakeLocator(features, {
        locations: { N2: nowhere, N4: nowhere },
        withoutCountryEverywhere: true,
        ...options,
      });
    const withoutRunState = (summary: RunSummary) => ({
      processed: summary.processed,
      totals: summary.totals,
      skips: summary.skips,
      transliterationErrorsByPair: summary.transliterationErrorsByPair,
      ignoredEntries: summary.ignoredEntries,
    });

    const uninterrupted = async () => {
      await resetDatabase(db.client);
      await seed(features);
      return withoutRunState(await run(runOptions(), depsFor(postgres, locatorFor())));
    };

    it("saves the counts up to the saved position", async () => {
      await seed(features);
      failPlanningOnce("N4");
      await rejection(run(runOptions(), depsFor(postgres, locatorFor())));
      const { rows } = await db.client.query(`SELECT counts FROM osm_transliterator_checkpoint`);
      expect(rows[0].counts).toStrictEqual({
        processed: 2,
        totals: { de: 1, lt: 1, ru: 1 },
        skips: { wholeFeature: 1, validation: 0, emptyResult: 0, transliterationError: 0 },
        transliterationErrorsByPair: {},
        ignoredEntries: { country: 2 },
      });
    });

    it("gives a run resumed after a failure the counts of a run that was never stopped", async () => {
      await seed(features);
      failPlanningOnce("N4");
      await rejection(run(runOptions(), depsFor(postgres, locatorFor())));
      const resumed = await run(runOptions(), depsFor(postgres, locatorFor()));
      expect(resumed.resumed).toBe(true);
      expect(withoutRunState(resumed)).toStrictEqual(await uninterrupted());
    });
  });

  describe("a stop signal", () => {
    const stopReason = new Error("Stopped by SIGINT");

    const stopWhenPlanned = (id: string, stop: AbortController) =>
      whenPlanned(id, () => stop.abort(stopReason));

    it("stops after the current feature, saving its position and the counts, and the rerun resumes after it", async () => {
      await seed(FIVE_VILLAGES);
      const stop = new AbortController();
      stopWhenPlanned("N3", stop);
      const locator = fakeLocator(FIVE_VILLAGES);
      const stopped = await run(
        runOptions(),
        depsFor(postgres, locator, { stopSignal: stop.signal }),
      );
      expect(vi.mocked(pipeline.planFeature)).toHaveBeenCalledTimes(3);
      expect(stopped).toMatchObject({ stopped: true, resumed: false, processed: 3 });
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N3" }]);
      expect(Object.keys((await readAllTags(db.client)).N3)).toEqual(
        expect.arrayContaining(MARKERS),
      );
      expect(formatSummary(stopped).split("\n")[0]).toMatch(/^Stopped before the end/);

      vi.mocked(pipeline.planFeature).mockImplementation(actualPlanFeature);
      const locatorAfter = fakeLocator(FIVE_VILLAGES);
      const resumed = await run(runOptions(), depsFor(postgres, locatorAfter));
      expect(locatorAfter.calls).toEqual(["N4", "N5"]);
      expect(resumed).toMatchObject({ stopped: false, resumed: true, processed: 5 });
      expect(await readCheckpointRows(db.client)).toEqual([]);

      await resetDatabase(db.client);
      await seed(FIVE_VILLAGES);
      const whole = await run(runOptions(), depsFor(postgres, fakeLocator(FIVE_VILLAGES)));
      expect(resumed.totals).toStrictEqual(whole.totals);
      expect(resumed.skips).toStrictEqual(whole.skips);
    });

    it("drops the features located ahead, their missing countries included", async () => {
      await seed(FIVE_VILLAGES);
      const stop = new AbortController();
      stopWhenPlanned("N2", stop);
      const locator = fakeLocator(FIVE_VILLAGES, { withoutCountryEverywhere: true });
      const stopped = await run(
        runOptions({ batchSize: 10 }),
        depsFor(postgres, locator, { stopSignal: stop.signal }),
      );
      expect(locator.calls).toEqual(["N1", "N2", "N3", "N4", "N5"]);
      expect(stopped).toMatchObject({
        stopped: true,
        processed: 2,
        ignoredEntries: { country: 2 },
      });
      const { rows } = await db.client.query(`SELECT counts FROM osm_transliterator_checkpoint`);
      expect(rows[0].counts).toMatchObject({ processed: 2, ignoredEntries: { country: 2 } });
      const tags = await readAllTags(db.client);
      expect(Object.keys(tags.N3)).toEqual(["name", "place"]);
    });

    it("keeps the initial checkpoint when stopped before the first feature", async () => {
      await seed(FIVE_VILLAGES);
      const stop = new AbortController();
      stop.abort(stopReason);
      const locator = fakeLocator(FIVE_VILLAGES);
      const stopped = await run(
        runOptions(),
        depsFor(postgres, locator, { stopSignal: stop.signal }),
      );
      expect(locator.calls).toEqual([]);
      expect(stopped).toMatchObject({ stopped: true, resumed: false, processed: 0 });
      expect(await postgres.readCheckpoint()).toMatchObject({
        position: null,
        counts: { processed: 0 },
      });
    });

    it("keeps a saved position and its counts when it comes before the first feature of a resume", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const saved = await db.client.query(`SELECT * FROM osm_transliterator_checkpoint`);
      const stop = new AbortController();
      stop.abort(stopReason);
      const stopped = await run(
        runOptions(),
        depsFor(postgres, fakeLocator(FIVE_VILLAGES), { stopSignal: stop.signal }),
      );
      expect(stopped).toMatchObject({ stopped: true, resumed: true, processed: 2 });
      expect((await db.client.query(`SELECT * FROM osm_transliterator_checkpoint`)).rows).toEqual(
        saved.rows,
      );
    });

    it("finishes a run whose last feature is done when the stop comes", async () => {
      await seed(FIVE_VILLAGES);
      const stop = new AbortController();
      stopWhenPlanned("N5", stop);
      const summary = await run(
        runOptions(),
        depsFor(postgres, fakeLocator(FIVE_VILLAGES), { stopSignal: stop.signal }),
      );
      expect(summary).toMatchObject({ stopped: false, processed: 5 });
      expect(await readCheckpointRows(db.client)).toEqual([]);
    });
  });

  describe("progress lines", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const clockedDeps = (
      locator: FakeLocator,
      count: RunDeps["postgres"]["countFeatures"] = async () => 5,
    ) => {
      const lines: string[] = [];
      vi.mocked(pipeline.planFeature).mockImplementation((...args) => {
        vi.advanceTimersByTime(10_000);
        return actualPlanFeature(...args);
      });
      const deps = depsFor({ ...postgres, countFeatures: count }, locator, {
        progress: line => lines.push(line),
      });
      return { deps, lines };
    };

    const oneBatch = () => runOptions({ batchSize: 500 });

    const slowlyTransliterated = (
      features: SeedFeature[],
      takes: () => Promise<void>,
    ): { deps: RunDeps; lines: string[] } => {
      const lines: string[] = [];
      const deps = depsFor(postgres, fakeLocator(features), {
        progress: line => lines.push(line),
        getTransliterate: () => async (texts, options) => {
          await takes();
          vi.advanceTimersByTime(20_000);
          return libraryTransliterateFunction(texts, options);
        },
      });
      return { deps, lines };
    };

    const SEVEN_VILLAGES = [...FIVE_VILLAGES, village(6, "Westwood"), village(7, "Eastgate")];

    it("names the features lock while maintenance holds it and keeps reporting during lookup", async () => {
      await seed(FIVE_VILLAGES);
      await db.client.query("BEGIN; LOCK TABLE features IN SHARE UPDATE EXCLUSIVE MODE");
      const lines: string[] = [];
      const locator = fakeLocator(FIVE_VILLAGES, {
        onLocate: id => {
          if (id === "N1") vi.advanceTimersByTime(28_000);
        },
      });
      const startedAt = Date.now();
      const running = run(
        oneBatch(),
        depsFor({ ...postgres, countFeatures: async () => 5 }, locator, {
          progress: line => lines.push(line),
        }),
      );
      try {
        await expect
          .poll(async () => {
            const waiting = await db.client.query(
              `SELECT 1 FROM pg_locks WHERE database = ${THIS_DATABASE} AND relation = 'features'::regclass
                 AND mode = 'ShareLock' AND NOT granted`,
            );
            return waiting.rowCount;
          })
          .toBe(1);
        vi.advanceTimersByTime(startedAt + 29_999 - Date.now());
        expect(lines).toEqual([]);
        vi.advanceTimersByTime(32_001);
        expect(lines).toEqual(Array(2).fill("Progress: waiting for the SHARE lock on features"));
      } finally {
        await db.client.query("ROLLBACK");
        await running;
      }
      expect(lines[2]).toBe("Progress: 0 of 5 features (0.0%)");
      vi.advanceTimersByTime(60_000);
      expect(lines).toHaveLength(3);
    });

    it("clears the timer when setup fails", async () => {
      const progress = vi.fn();
      const failing = {
        ...postgres,
        lockRun: async () => {
          throw new Error("could not connect");
        },
      };
      await expect(
        run(oneBatch(), depsFor(failing, fakeLocator([]), { progress })),
      ).rejects.toThrow("could not connect");
      vi.advanceTimersByTime(60_000);
      expect(progress).not.toHaveBeenCalled();
    });

    it("go out every 30 seconds with the total, the rate and the time left", async () => {
      await seed(SEVEN_VILLAGES);
      const { deps, lines } = clockedDeps(fakeLocator(SEVEN_VILLAGES), async () => 7);
      await run(oneBatch(), deps);
      expect(lines).toEqual([
        "Progress: 2 of 7 features (28.5%), under 0.1 features/second, about 1 min left",
        "Progress: 5 of 7 features (71.4%), under 0.1 features/second, less than a minute left",
      ]);
      expect(deps.warnings).toEqual([NO_COUNTRY_GRID_WARNING]);
    });

    it.each([5, 6])("reports a pending final write with batch size %i", async batchSize => {
      await seed(FIVE_VILLAGES);
      const progress = vi.fn();
      const slowWrite: PostgresAdapter = {
        ...postgres,
        countFeatures: async () => FIVE_VILLAGES.length,
        write: async batch => {
          await new Promise<void>(resolve => setImmediate(resolve));
          vi.advanceTimersByTime(90_000);
          return postgres.write(batch);
        },
      };
      const summary = await run(
        runOptions({ batchSize }),
        depsFor(slowWrite, fakeLocator(FIVE_VILLAGES), { progress }),
      );
      expect(progress.mock.calls.flat()).toEqual(
        Array(3).fill("Progress: 5 features planned, finishing the final batch"),
      );
      expect(summary.processed).toBe(5);
      expect(await postgres.readCheckpoint()).toBeUndefined();
    });

    it("count the features done before a resume as done", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const { deps, lines } = clockedDeps(fakeLocator(FIVE_VILLAGES));
      await run(oneBatch(), deps);
      expect(lines).toEqual([
        "Progress: 4 of 5 features (80.0%), under 0.1 features/second, less than a minute left",
      ]);
    });

    it("go on without a total when the count fails, after a line that says so", async () => {
      await seed(FIVE_VILLAGES);
      const { deps, lines } = clockedDeps(fakeLocator(FIVE_VILLAGES), async () => {
        throw new Error("canceling statement due to lock timeout");
      });
      await run(oneBatch(), deps);
      expect(lines).toEqual([
        "Progress: could not count the features in scope, so the progress lines give no total: canceling statement due to lock timeout",
        "Progress: 2 features done, under 0.1 features/second",
      ]);
    });

    it("say the count is still going, and the run ends it when it finishes first", async () => {
      await seed(FIVE_VILLAGES);
      const signals: AbortSignal[] = [];
      const { deps, lines } = clockedDeps(
        fakeLocator(FIVE_VILLAGES),
        ({ signal }) =>
          new Promise((_, reject) => {
            if (signal) signals.push(signal);
            signal?.addEventListener("abort", () => reject(signal.reason));
          }),
      );
      const summary = await run(oneBatch(), deps);
      expect(summary.processed).toBe(5);
      expect(lines).toEqual([
        "Progress: 2 features done (still counting the features in scope), under 0.1 features/second",
      ]);
      expect(signals.map(signal => signal.aborted)).toEqual([true]);
    });

    it("suggest no worker beyond the machine's cores", async () => {
      await seed(SEVEN_VILLAGES);
      const { deps, lines } = slowlyTransliterated(SEVEN_VILLAGES, async () => undefined);
      await run(runOptions({ concurrency: 1 }), { ...deps, cores: 1 });
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).toMatch(
          /\(transliteration held it up 100% of the time; this machine has no core free for another worker\)$/,
        );
      }
    });

    it("say when transliteration held the run up at --concurrency 1, and suggest 2", async () => {
      await seed(SEVEN_VILLAGES);
      const { deps, lines } = slowlyTransliterated(SEVEN_VILLAGES, async () => undefined);
      await run(runOptions({ concurrency: 1 }), deps);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).toMatch(
          /\(transliteration held it up 100% of the time: try --concurrency 2\)$/,
        );
      }
    });

    it("above --concurrency 1, say when the run waited for a batch being transliterated, and suggest one more worker", async () => {
      await seed(SEVEN_VILLAGES);
      const { deps, lines } = slowlyTransliterated(
        SEVEN_VILLAGES,
        () => new Promise(resolve => setTimeout(resolve, 200)),
      );
      await run(runOptions({ concurrency: 2 }), deps);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).toMatch(
          /\(transliteration held it up 100% of the time: try --concurrency 3\)$/,
        );
      }
    });

    it("count the features in scope with the run's --include-poi", async () => {
      await seed(FIVE_VILLAGES);
      const asked: boolean[] = [];
      const { deps } = clockedDeps(fakeLocator(FIVE_VILLAGES), async ({ includePoi }) => {
        asked.push(includePoi);
        return 5;
      });
      await run(runOptions({ includePoi: true }), deps);
      expect(asked).toEqual([true]);
    });
  });

  describe("per-language totals", () => {
    it("list every target language, with 0 for those that got nothing", async () => {
      const features = [village(1, "123"), village(2, "456")];
      await seed(features);
      const nowhere: FeatureLocation = { chain: [] };
      const locations = { N1: nowhere, N2: nowhere };
      const summary = await run(
        runOptions(),
        depsFor(postgres, fakeLocator(features, { locations })),
      );
      expect(summary.totals).toEqual({ de: 0, lt: 0, ru: 0 });
      expect(formatSummary(summary)).toContain(
        "Names filled per language:\n  de: 0\n  lt: 0\n  ru: 0\nSkipped:",
      );

      await resetDatabase(db.client);
      await seed(features);
      const all = await run(
        runOptions({ targetLangs: undefined }),
        depsFor(postgres, fakeLocator(features, { locations })),
      );
      expect(Object.keys(all.totals).sort()).toEqual([...SUPPORTED_LANGUAGES].sort());
      expect(Object.values(all.totals).every(count => count === 0)).toBe(true);
    });

    it("add the engine's real row counts to the target languages", async () => {
      const features = [village(1, "Lakeview"), village(2, "Oakridge", { "name:de": "Oakridge" })];
      await seed(features);
      const summary = await run(runOptions(), depsFor(postgres, fakeLocator(features)));
      expect(summary.totals).toEqual({ de: 1, lt: 2, ru: 2 });
    });
  });

  describe("a clean finish", () => {
    it("deletes the checkpoint; a second run scans everything and finds nothing new", async () => {
      const tagOnly: SeedFeature = {
        osmType: "N",
        osmId: 7,
        tags: { place: "village", "name:sr-Cyrl": "София" },
        point: { lat: 7, lon: -7 },
      };
      const features = [
        village(1, "Lakeview"),
        village(2, "Београд"),
        village(3, "Oakridge"),
        village(4, "Нови Сад", { "name:sr": "Нови Сад" }),
        village(5, "Riverside"),
        village(6, "Maplewood"),
        tagOnly,
      ];
      const nowhere: FeatureLocation = { chain: [] };
      const locations = { N2: SERBIA_SR, N4: SERBIA_SR, N6: nowhere, N7: nowhere };
      await seed(features);
      const options = runOptions({ targetLangs: ["de", "en", "lt", "ru", "sr"] });

      const first = await run(options, depsFor(postgres, fakeLocator(features, { locations })));
      expect(first.skips).toEqual({
        wholeFeature: 0,
        validation: 0,
        emptyResult: 0,
        transliterationError: 0,
      });
      expect(totalOf(first)).toBeGreaterThan(0);
      expect(await readCheckpointRows(db.client)).toEqual([]);
      const afterFirst = await readAllTags(db.client);
      expect(afterFirst.N6["name:en:x-translit"]).toBe("Maplewood");
      expect(afterFirst.N6["name:lt:x-translit"]).toBeDefined();
      expect(afterFirst.N6["name:sr-Latn:x-translit"]).toBeDefined();
      expect(afterFirst.N7["name:ru:x-translit"]).toBe("София");
      expect(afterFirst.N4["name:sr"]).toBe("Нови Сад");

      const writes: WriteBatch[] = [];
      const recording: PostgresAdapter = {
        ...postgres,
        write: async batch => {
          writes.push(batch);
          return postgres.write(batch);
        },
      };
      const locator = fakeLocator(features, { locations });
      const second = await run(options, depsFor(recording, locator));
      expect(second.resumed).toBe(false);
      expect(locator.calls).toEqual(["N1", "N2", "N3", "N4", "N5", "N6", "N7"]);
      expect(writes).toEqual([]);
      expect(second.totals).toEqual({ de: 0, en: 0, lt: 0, ru: 0, sr: 0 });
      expect(await readAllTags(db.client)).toEqual(afterFirst);
      expect(await readCheckpointRows(db.client)).toEqual([]);
    });
  });

  describe("features without coordinates", () => {
    it("are never located and get an empty chain, and a boundary still uses its own default_language", async () => {
      const features: SeedFeature[] = [
        { osmType: "N", osmId: 1, tags: { place: "village", name: "Lakeview" } },
        {
          osmType: "R",
          osmId: 5,
          tags: {
            type: "boundary",
            boundary: "administrative",
            admin_level: "8",
            name: "Lakeview",
            default_language: "fr",
          },
        },
      ];
      await seed(features);
      const locator = fakeLocator(features);
      await run(runOptions({ targetLangs: ["de", "lt"] }), depsFor(postgres, locator));

      expect(locator.calls).toEqual([]);
      const planned = vi.mocked(pipeline.planFeature).mock.calls;
      expect(planned.map(([feature]) => `${feature.osmType}${feature.osmId}`)).toEqual([
        "N1",
        "R5",
      ]);
      for (const [, location] of planned) expect(location).toStrictEqual({ chain: [] });

      const tags = await readAllTags(db.client);
      expect(tags.R5["name:lt:x-translit"]).toBe("Lakevjev");
      expect(tags.R5["name:de:x-translit"]).toBe("Lakeview");
      expect(tags.N1["name:de:x-translit"]).toBe("Lakeview");
      expect(tags.N1["name:lt:x-translit"]).toBe("Leikviu");
    });
  });

  describe("checkpoints and the direct-write queue", () => {
    it("saves a checkpoint only once the direct writes of every feature up to it are in the database", async () => {
      const features = [
        village(1, "Lakeview", { "name:en": "Lakeview" }),
        village(2, "Oakridge", { "name:en": "Oakridge" }),
        village(3, "Riverside"),
        village(4, "Pinecrest", { "name:en": "Pinecrest" }),
        village(5, "Fairfield", { "name:en": "Fairfield" }),
        village(6, "Београд"),
        village(7, "Нови Сад", { "name:sr": "Нови Сад" }),
      ];
      const locations: Record<string, FeatureLocation> = { N6: SERBIA_SR, N7: SERBIA_SR };
      await seed(features);
      const options = runOptions({ targetLangs: ["de", "en", "sr"], batchSize: 3 });
      const planOptions = { targetLangs: options.targetLangs };
      const directWritesOf = (index: number) => {
        const { osmType, osmId, tags } = features[index];
        return pipeline.planFeature(
          { osmType, osmId, tags },
          locations[`${osmType}${osmId}`] ?? CANADA_EN,
          planOptions,
        ).directWrites;
      };
      const expected = features.map((_, index) => directWritesOf(index));
      expect(expected.map(writes => writes.length)).toEqual([0, 0, 1, 0, 0, 1, 1]);
      expect(expected.flat().map(write => write.key)).toEqual([
        "name:en:x-translit",
        "name:sr-Latn:x-translit",
        "name:sr-Latn:x-translit",
      ]);

      const checkUpTo = async (count: number) => {
        const tags = await readAllTags(db.client);
        for (const writes of expected.slice(0, count)) {
          for (const write of writes) {
            expect(tags[`${write.osmType}${write.osmId}`][write.key]).toBe(write.value);
          }
        }
      };

      const positions: string[] = [];
      const checking: PostgresAdapter = {
        ...postgres,
        saveCheckpoint: async (position, flags, inputs, counts) => {
          if (position) {
            const id = `${position.osmType}${position.osmId}`;
            positions.push(id);
            await checkUpTo(features.findIndex(f => `${f.osmType}${f.osmId}` === id) + 1);
          }
          return postgres.saveCheckpoint(position, flags, inputs, counts);
        },
        deleteCheckpoint: async () => {
          positions.push("end");
          await checkUpTo(features.length);
          return postgres.deleteCheckpoint();
        },
      };
      await run(options, depsFor(checking, fakeLocator(features, { locations })));
      expect(positions).toEqual(["N3", "N6", "end"]);
    });
  });

  describe("the pipeline", () => {
    const villages = (count: number) =>
      Array.from({ length: count }, (_, index) => village(index + 1, `Village ${index + 1}`));

    it("writes each batch in one statement, each feature once, and saves after each write", async () => {
      await seed(FIVE_VILLAGES);
      const events: string[] = [];
      const recording: PostgresAdapter = {
        ...postgres,
        write: async batch => {
          events.push(
            `write ${batch.entries.map(entry => `${entry.osmType}${entry.osmId}`).join(",")}`,
          );
          for (const entry of batch.entries) {
            expect(Object.keys(entry.tags).sort()).toEqual(MARKERS);
          }
          return postgres.write(batch);
        },
        saveCheckpoint: async (position, ...rest) => {
          events.push(position ? `save ${position.osmType}${position.osmId}` : "start");
          return postgres.saveCheckpoint(position, ...rest);
        },
        deleteCheckpoint: async () => {
          events.push("delete");
          return postgres.deleteCheckpoint();
        },
      };
      const summary = await run(runOptions(), depsFor(recording, fakeLocator(FIVE_VILLAGES)));
      expect(events).toEqual([
        "start",
        "write N1,N2",
        "save N2",
        "write N3,N4",
        "save N4",
        "write N5",
        "delete",
      ]);
      expect(summary.totals).toEqual({ de: 5, lt: 5, ru: 5 });
    });

    it(`locates ${LOCATE_BATCH_SIZE} features at a time, one batch ahead, and processes them in order`, async () => {
      const features = villages(2 * LOCATE_BATCH_SIZE + 500);
      await seed(features);
      const plannedWhenAsked: number[] = [];
      const locator = fakeLocator(features, {
        onLocate: id => {
          if (Number(id.slice(1)) % LOCATE_BATCH_SIZE === 1) {
            plannedWhenAsked.push(vi.mocked(pipeline.planFeature).mock.calls.length);
          }
        },
      });
      const summary = await run(runOptions({ batchSize: 500 }), depsFor(postgres, locator));
      expect(locator.batches).toEqual([LOCATE_BATCH_SIZE, LOCATE_BATCH_SIZE, 500]);
      expect(plannedWhenAsked[0]).toBe(0);
      expect(plannedWhenAsked[1]).toBeLessThan(LOCATE_BATCH_SIZE);
      expect(plannedWhenAsked[2]).toBeGreaterThanOrEqual(LOCATE_BATCH_SIZE);
      expect(plannedWhenAsked[2]).toBeLessThan(2 * LOCATE_BATCH_SIZE);
      expect(locator.calls).toEqual(features.map(feature => `N${feature.osmId}`));
      expect(
        vi.mocked(pipeline.planFeature).mock.calls.map(([feature]) => `N${feature.osmId}`),
      ).toEqual(features.map(feature => `N${feature.osmId}`));
      expect(summary.processed).toBe(features.length);
    }, 60_000);

    it("goes on locating and planning the next batch while a batch is written", async () => {
      const features = villages(6);
      await seed(features);
      let planned: () => void = () => undefined;
      const n4Planned = new Promise<void>(resolve => {
        planned = resolve;
      });
      whenPlanned("N4", () => planned());
      let writes = 0;
      const slow: PostgresAdapter = {
        ...postgres,
        write: async batch => {
          writes++;
          if (writes === 1) {
            await Promise.race([
              n4Planned,
              new Promise((_, reject) =>
                setTimeout(
                  () => reject(new Error("N4 was not planned during the first write")),
                  5_000,
                ),
              ),
            ]);
          }
          return postgres.write(batch);
        },
      };
      const summary = await run(runOptions(), depsFor(slow, fakeLocator(features)));
      expect(summary).toMatchObject({ stopped: false, processed: 6 });
      expect(writes).toBe(3);
    });
  });

  describe("features without a country boundary", () => {
    it("counts them in the summary and prints the count", async () => {
      await seed(FIVE_VILLAGES);
      const locator = fakeLocator(FIVE_VILLAGES, { withoutCountry: ["N1", "N2", "N4"] });
      const summary = await run(runOptions(), depsFor(postgres, locator));
      expect(summary.ignoredEntries).toEqual({ country: 3 });
      expect(formatSummary(summary).split("\n")).toContain(
        "Features without a country boundary: 3",
      );
    });

    it("prints no such line when there are none", async () => {
      await seed(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, fakeLocator(FIVE_VILLAGES)));
      expect(summary.ignoredEntries).toEqual({});
      expect(formatSummary(summary)).not.toContain("country");
    });
  });
});

describe("a restart doesn't change output", () => {
  const CANADA_RELATION: SeedFeature = {
    osmType: "R",
    osmId: 1428125,
    tags: {
      type: "boundary",
      boundary: "administrative",
      admin_level: "2",
      "ISO3166-1:alpha2": "CA",
      default_language: "en",
    },
  };
  const A = village(1, "Lakeview");
  const B = village(2, "Lakeview");
  const FEATURES = [CANADA_RELATION, A, B];
  const AREA = "ST_GeomFromText('POLYGON((-3 0, 0 0, 0 3, -3 3, -3 0))', 4326)";

  const seedBoundaries = async (client: pg.Client) => {
    await insertFeatures(client, FEATURES);
    await client.query(
      `INSERT INTO features (osm_type, osm_id, tags, geom)
       VALUES ('R', 5000, '{"type": "boundary", "boundary": "administrative", "admin_level": "8", "name": "Lakeview County"}', ${AREA})`,
    );
    await client.query(
      `CREATE TABLE country_osm_grid (country_code varchar(2), area double precision, geometry geometry);
       INSERT INTO country_osm_grid VALUES ('ca', 9, ${AREA})`,
    );
  };

  const depsWith = (postgres: PostgresAdapter): RunDeps => ({
    postgres,
    installedPackages: INSTALLED_PACKAGES,
    getTransliterate: () => libraryTransliterateFunction,
    warn: () => undefined,
  });

  it("gives B the same tags with and without a restart after A's checkpoint", async () => {
    const options = runOptions({ targetLangs: undefined, batchSize: 1 });
    vi.mocked(pipeline.planFeature).mockClear();
    vi.mocked(pipeline.planFeature).mockImplementation(actualPlanFeature);

    const straight = await databases.create("straight");
    await seedBoundaries(straight.client);
    const straightPostgres = postgresFor(straight);
    const whole = await run(options, depsWith(straightPostgres));
    expect(whole.ignoredEntries).toEqual({});

    const restarted = await databases.create("restarted");
    await seedBoundaries(restarted.client);
    const restartedPostgres = postgresFor(restarted);
    failPlanningOnce("N2");
    const error = await rejection(run(options, depsWith(restartedPostgres)));
    expect(error.message).toBe("N2: killed");
    expect(await readCheckpointRows(restarted.client)).toMatchObject([{ position: "N1" }]);
    const summary = await run(options, depsWith(restartedPostgres));
    expect(summary.resumed).toBe(true);

    const located = vi
      .mocked(pipeline.planFeature)
      .mock.calls.filter(([feature]) => feature.osmId === 2)
      .map(([, location]) => location);
    expect(located).toHaveLength(3);
    for (const location of located) {
      expect(location).toEqual({
        chain: [{ id: "R5000" }, { id: "R1428125", defaultLanguage: "en" }],
        countryCode: "ca",
      });
    }

    const straightTags = await readAllTags(straight.client);
    const restartedTags = await readAllTags(restarted.client);
    expect(restartedTags.N2).toEqual(straightTags.N2);
    expect(restartedTags).toEqual(straightTags);
    for (const tags of [straightTags, restartedTags]) {
      expect(tags.N2["name:lt:x-translit"]).toBeDefined();
      expect(tags.N2["name:lt:x-translit"]).not.toBe(tags.N2.name);
    }
  });
});
