import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkpointTableExists,
  featuresTableOid,
  insertFeatures,
  NOMINATIM_SETUP_DATA_DATE,
  readAllTags,
  readCheckpointRows,
  resetDatabase,
  SETUP_DATA_DATE,
  type SeedFeature,
  type ThrowawayDatabase,
  throwawayDatabases,
} from "../test/throwaway-db";
import { createNominatimAdapter, type Fetch, type Located } from "./adapter/nominatim";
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
  NOMINATIM_LOOKUPS_IN_FLIGHT,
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

const afterSaving = (
  postgres: PostgresAdapter,
  id: string,
  action: () => unknown,
): PostgresAdapter => ({
  ...postgres,
  saveCheckpoint: async (position, flags, inputs, counts) => {
    await postgres.saveCheckpoint(position, flags, inputs, counts);
    if (`${position.osmType}${position.osmId}` === id) await action();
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

type FakeNominatimOptions = {
  locations?: Record<string, FeatureLocation>;
  failOnCall?: number;
  ignored?: Record<string, string[]>;
  onLocate?: (id: string) => void | Promise<void>;
  ignoreCountryOnEveryCall?: boolean;
  dataDate?: () => string;
  defaultLanguages?: Map<string, string | null>;
};

const fakeNominatim = (features: SeedFeature[], options: FakeNominatimOptions = {}) => {
  const byPoint = new Map(
    features
      .filter(feature => feature.point)
      .map(feature => [
        `${feature.point?.lat},${feature.point?.lon}`,
        `${feature.osmType}${feature.osmId}`,
      ]),
  );
  const calls: string[] = [];
  const lookups: string[][] = [];
  return {
    calls,
    lookups,
    readDataDate: async () => options.dataDate?.() ?? NOMINATIM_SETUP_DATA_DATE,
    findDefaultLanguages: async (ids: readonly string[]) => {
      lookups.push([...ids]);
      return new Map([...(options.defaultLanguages ?? [])].filter(([id]) => ids.includes(id)));
    },
    locate: async (lat: number, lon: number): Promise<Located> => {
      const id = byPoint.get(`${lat},${lon}`) ?? `unknown point ${lat},${lon}`;
      const call = calls.push(id);
      await options.onLocate?.(id);
      if (options.failOnCall === call) {
        throw new Error("Nominatim GET http://nominatim.test/reverse: HTTP 503: unavailable");
      }
      return {
        location: options.locations?.[id] ?? CANADA_EN,
        ignoredEntries: options.ignoreCountryOnEveryCall
          ? ["country"]
          : (options.ignored?.[id] ?? []),
      };
    },
  };
};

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
  const parsed = parseFlags(["--db-url", "unused", "--nominatim-url", "http://unused", ...args]);
  if (parsed.help) throw new Error("unexpected --help");
  return parsed.options;
};

const depsFor = (
  postgres: PostgresAdapter,
  nominatim: RunDeps["nominatim"],
  overrides: Partial<RunDeps> = {},
): RunDeps & { warnings: string[] } => {
  const warnings: string[] = [];
  return {
    nominatim,
    postgres,
    installedPackages: INSTALLED_PACKAGES,
    getTransliterate: () => libraryTransliterateFunction,
    warn: line => warnings.push(line),
    warnings,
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

  const killAfterSecondFeature = async (options: RunOptions) => {
    const nominatim = fakeNominatim(FIVE_VILLAGES, { failOnCall: 4 });
    const error = await rejection(run(options, depsFor(postgres, nominatim)));
    expect(error.message).toMatch(/^N4: /);
    expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);
  };

  describe("on startup", () => {
    it("creates a missing checkpoint table and starts from the beginning", async () => {
      await seed(FIVE_VILLAGES);
      expect(await checkpointTableExists(db.client)).toBe(false);
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, nominatim));
      expect(await checkpointTableExists(db.client)).toBe(true);
      expect(nominatim.calls).toEqual(["N1", "N2", "N3", "N4", "N5"]);
      expect(summary.resumed).toBe(false);
      expect(await readCheckpointRows(db.client)).toEqual([]);
    });
  });

  describe("resuming", () => {
    it("picks up right after the saved position after a killed run", async () => {
      await seed(FIVE_VILLAGES);
      const killed = failingWriteOnCall(postgres, 2);
      const error = await rejection(
        run(runOptions(), depsFor(killed, fakeNominatim(FIVE_VILLAGES))),
      );
      expect(error.message).toBe("Writing names to 2 features: connection lost");
      expect(await readCheckpointRows(db.client)).toEqual([
        {
          position: "N2",
          flags: { includePoi: false, targetLangs: ["de", "lt", "ru"] },
        },
      ]);

      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, nominatim));
      expect(nominatim.calls).toEqual(["N3", "N4", "N5"]);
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

      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const error = await rejection(run(second, depsFor(postgres, nominatim)));
      expect(error.message).toContain("osm_transliterator_checkpoint (at N2)");
      expect(error.message).toMatch(/different flags/);
      expect(exitCodeFor(error)).toBe(2);
      expect(error.message).toMatch(/rerun with the original flags/);
      expect(error.message).toMatch(/delete the checkpoint row/);
      expect(error.message.split("\n")).toEqual(
        expect.arrayContaining([`  Saved:    ${saved}`, `  This run: ${current}`]),
      );
      expect(nominatim.calls).toEqual([]);
      expect(await readCheckpointRows(db.client)).toEqual(savedRow);
    });

    it("reports a mismatch, not a crash, for a stored --target-langs that is not a list", async () => {
      await seed(FIVE_VILLAGES);
      await postgres.createCheckpointTable();
      await db.client.query(
        `INSERT INTO osm_transliterator_checkpoint (osm_type, osm_id, flags)
         VALUES ('N', 2, '{"includePoi": false, "targetLangs": "de,lt,ru"}')`,
      );
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const error = await rejection(run(runOptions(), depsFor(postgres, nominatim)));
      expect(error.message).toMatch(/different flags/);
      expect(error.message).toContain('--target-langs "de,lt,ru"');
      expect(nominatim.calls).toEqual([]);
    });

    it("resumes from a stored row whose flags and inputs match", async () => {
      await seed(FIVE_VILLAGES);
      await postgres.createCheckpointTable();
      await db.client.query(
        `INSERT INTO osm_transliterator_checkpoint (osm_type, osm_id, flags, inputs, counts)
         VALUES ('N', 3, '{"targetLangs": ["de", "lt", "ru"], "prefixed": true, "includePoi": false}', $1, $2)`,
        [
          {
            packages: [...INSTALLED_PACKAGES].reverse(),
            featuresTable: await featuresTableOid(db.client),
            dataDate: SETUP_DATA_DATE,
          },
          {
            processed: 3,
            totals: { de: 3, lt: 2 },
            skips: { wholeFeature: 1, validation: 2, emptyResult: 3, transliterationError: 4 },
            transliterationErrorsByPair: { "en->ru": 4 },
            ignoredEntries: { "6": 1 },
          },
        ],
      );
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, nominatim));
      expect(summary.resumed).toBe(true);
      expect(nominatim.calls).toEqual(["N4", "N5"]);
      expect(summary).toMatchObject({
        processed: 5,
        totals: { de: 5, lt: 4, ru: 2 },
        skips: { wholeFeature: 1, validation: 2, emptyResult: 3, transliterationError: 4 },
        transliterationErrorsByPair: { "en->ru": 4 },
        ignoredEntries: { "6": 1 },
      });
    });

    it("resumes with --target-langs en,fr after a run with fr,en", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(parsedOptions("--target-langs", "fr,en", "--batch-size", "2"));
      expect(await readCheckpointRows(db.client)).toMatchObject([
        { flags: { targetLangs: ["en", "fr"] } },
      ]);
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const summary = await run(
        parsedOptions("--target-langs", "en,fr", "--batch-size", "2"),
        depsFor(postgres, nominatim),
      );
      expect(summary.resumed).toBe(true);
      expect(nominatim.calls).toEqual(["N3", "N4", "N5"]);
    });

    it("resumes with a different --batch-size and --concurrency", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(parsedOptions("--batch-size", "2", "--concurrency", "1"));
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const concurrencies: number[] = [];
      const summary = await run(
        parsedOptions("--batch-size", "3", "--concurrency", "4"),
        depsFor(postgres, nominatim, {
          getTransliterate: concurrency => {
            concurrencies.push(concurrency);
            return libraryTransliterateFunction;
          },
        }),
      );
      expect(summary.resumed).toBe(true);
      expect(nominatim.calls).toEqual(["N3", "N4", "N5"]);
      expect(concurrencies).toEqual([4]);
    });

    it("resumes with a --target-langs naming all 52 after a run without it", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(parsedOptions("--batch-size", "2"));
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const summary = await run(
        parsedOptions(
          "--batch-size",
          "2",
          "--target-langs",
          [...SUPPORTED_LANGUAGES].reverse().join(","),
        ),
        depsFor(postgres, nominatim),
      );
      expect(summary.resumed).toBe(true);
      expect(nominatim.calls).toEqual(["N3", "N4", "N5"]);
    });

    it("reports a resumed run as resumed and a fresh run as not", async () => {
      await seed(FIVE_VILLAGES);
      const fresh = await run(runOptions(), depsFor(postgres, fakeNominatim(FIVE_VILLAGES)));
      expect(fresh.resumed).toBe(false);
      expect(formatSummary(fresh)).not.toContain(RESUMED_NOTE);
      expect(formatSummary(fresh)).toMatch(/^Features processed: 5\nNames filled per language:/);

      await resetDatabase(db.client);
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const resumed = await run(runOptions(), depsFor(postgres, fakeNominatim(FIVE_VILLAGES)));
      expect(resumed.resumed).toBe(true);
      expect(formatSummary(resumed).split("\n")[0]).toBe(RESUMED_NOTE);
    });
  });

  describe("setup checks before the first feature", () => {
    const QUEBEC: SeedFeature = {
      osmType: "R",
      osmId: 61549,
      tags: {
        type: "boundary",
        boundary: "administrative",
        admin_level: "4",
        name: "Québec",
        default_language: "fr",
      },
      point: { lat: 52, lon: -72 },
    };

    const refusedBeforeAnyFeature = async (
      nominatim: ReturnType<typeof fakeNominatim>,
      deps: Partial<RunDeps> = {},
    ): Promise<Error> => {
      const error = await rejection(run(runOptions(), depsFor(postgres, nominatim, deps)));
      expect(nominatim.calls).toEqual([]);
      expect(await checkpointTableExists(db.client)).toBe(false);
      expect(exitCodeFor(error)).toBe(1);
      return error;
    };

    it("accepts the same data date written in osm2pgsql's and Nominatim's own formats", async () => {
      await seed(FIVE_VILLAGES);
      const nominatim = fakeNominatim(FIVE_VILLAGES, {
        dataDate: () => "2026-12-04T21:19:52+00:00",
      });
      await run(runOptions(), depsFor(postgres, nominatim));
      expect(nominatim.calls).toHaveLength(5);
    });

    it("stops when features and Nominatim hold data of different dates", async () => {
      await seed(FIVE_VILLAGES);
      const nominatim = fakeNominatim(FIVE_VILLAGES, {
        dataDate: () => "2026-12-05T20:10:00+00:00",
      });
      const error = await refusedBeforeAnyFeature(nominatim);
      expect(error.message).toMatch(/^features and Nominatim hold data of different dates/);
      expect(error.message).toContain(
        "  features (osm2pgsql_properties current_timestamp): 2026-12-04T21:19:52Z\n",
      );
      expect(error.message).toContain(
        "  Nominatim (/status data_updated):                  2026-12-05T20:10:00Z\n",
      );
    });

    it.each(["yesterday", "2026-12-04T21:19:52"])(
      "stops when Nominatim's data_updated is not a date with a time zone: %s",
      async dataDate => {
        await seed(FIVE_VILLAGES);
        const nominatim = fakeNominatim(FIVE_VILLAGES, { dataDate: () => dataDate });
        const error = await refusedBeforeAnyFeature(nominatim);
        expect(error.message).toBe(
          `Nominatim's /status gives a data_updated that is not a time with a time zone: ${JSON.stringify(dataDate)}`,
        );
      },
    );

    it("stops when there is no osm2pgsql_properties table", async () => {
      await seed(FIVE_VILLAGES);
      await db.client.query("DROP TABLE osm2pgsql_properties");
      const error = await refusedBeforeAnyFeature(fakeNominatim(FIVE_VILLAGES));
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
      const error = await refusedBeforeAnyFeature(fakeNominatim(FIVE_VILLAGES));
      expect(error.message).toContain(
        `osm2pgsql_properties has no usable current_timestamp (${shown})`,
      );
    });

    it("stops when there is no features table", async () => {
      await db.client.query("DROP TABLE features");
      const error = await refusedBeforeAnyFeature(fakeNominatim([]));
      expect(error.message).toMatch(/^This database has no features table/);
    });

    it("stops when Nominatim has no default_language for a boundary that has one in features", async () => {
      await seed([QUEBEC, ...FIVE_VILLAGES]);
      const nominatim = fakeNominatim(FIVE_VILLAGES, {
        defaultLanguages: new Map([["R61549", null]]),
      });
      const error = await refusedBeforeAnyFeature(nominatim);
      expect(nominatim.lookups).toEqual([["R61549"]]);
      expect(error.message).toBe(
        "Nominatim was not imported with the extratags style: its /lookup gives no default_language " +
          "for R61549, which has default_language=fr in features. Without it no region language is " +
          "ever found. Re-import Nominatim with the extratags style (README, Setup step 3).",
      );
    });

    it("goes on when Nominatim has that boundary's default_language", async () => {
      await seed([QUEBEC, ...FIVE_VILLAGES]);
      const nominatim = fakeNominatim(FIVE_VILLAGES, {
        defaultLanguages: new Map([["R61549", "fr"]]),
      });
      const deps = depsFor(postgres, nominatim);
      await run(runOptions(), deps);
      expect(nominatim.lookups).toEqual([["R61549"]]);
      expect(deps.warnings).toEqual([]);
    });

    it("warns and goes on when Nominatim does not know that boundary at all", async () => {
      await seed([QUEBEC, ...FIVE_VILLAGES]);
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const deps = depsFor(postgres, nominatim);
      await run(runOptions(), deps);
      expect(deps.warnings).toEqual([
        "Could not check Nominatim's import style: its /lookup does not know R61549, which has default_language=fr in features.",
      ]);
      expect(nominatim.calls).toHaveLength(6);
    });

    it("makes no style check when no boundary in features has a default_language", async () => {
      await seed(FIVE_VILLAGES);
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      await run(runOptions(), depsFor(postgres, nominatim));
      expect(nominatim.lookups).toEqual([]);
    });
  });

  describe("inputs saved with the checkpoint", () => {
    const refusedResume = async (
      nominatim: ReturnType<typeof fakeNominatim>,
      deps: Partial<RunDeps> = {},
    ): Promise<Error> => {
      const savedRow = await readCheckpointRows(db.client);
      const error = await rejection(run(runOptions(), depsFor(postgres, nominatim, deps)));
      expect(error.message).toMatch(
        /^The saved checkpoint in osm_transliterator_checkpoint \(at N2\) was made with different inputs:\n/,
      );
      expect(error.message).toMatch(
        /\nNames already written are never replaced, so going on would mix names made from different inputs\. Either put the saved inputs back and rerun the same command to resume, or start over: delete the checkpoint row \(DELETE FROM osm_transliterator_checkpoint;\) and run again on a fresh import of features\.$/,
      );
      expect(exitCodeFor(error)).toBe(1);
      expect(nominatim.calls).toEqual([]);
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
        packages: INSTALLED_PACKAGES,
      });
    });

    it("refuses to resume after a package changed", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const error = await refusedResume(fakeNominatim(FIVE_VILLAGES), {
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
      const error = await refusedResume(fakeNominatim(FIVE_VILLAGES), {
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
      const error = await refusedResume(fakeNominatim(FIVE_VILLAGES));
      expect(error.message).toContain(
        "\n  features is not the same table any more: it was re-imported, or restored from a backup\n",
      );
    });

    it("refuses to resume after features and Nominatim both moved to a newer extract", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      await db.client.query(
        `UPDATE osm2pgsql_properties SET value = '2026-12-06T08:00:00Z' WHERE property = 'current_timestamp'`,
      );
      const nominatim = fakeNominatim(FIVE_VILLAGES, {
        dataDate: () => "2026-12-06T08:00:00+00:00",
      });
      const error = await refusedResume(nominatim);
      expect(error.message).toContain(
        "\n  data date of features and Nominatim: was 2026-12-04T21:19:52Z, now 2026-12-06T08:00:00Z\n",
      );
    });

    it.each([
      ["no inputs", "inputs = NULL"],
      ["no counts", "counts = NULL"],
      ["counts it cannot read", `counts = counts || '{"processed": -1}'`],
      ["counts without a skip count", `counts = counts #- '{skips,validation}'`],
    ])("refuses to resume from a row with %s, as saved by an earlier version", async (_, set) => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      await db.client.query(`UPDATE osm_transliterator_checkpoint SET ${set}`);
      const error = await refusedResume(fakeNominatim(FIVE_VILLAGES));
      expect(error.message).toContain(
        "\n  the checkpoint was saved by an earlier osm-transliterator, which did not record its inputs and counts\n",
      );
    });

    it("refuses to resume from a row saved by an earlier run without --prefixed", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      await db.client.query(
        `UPDATE osm_transliterator_checkpoint SET flags = flags || '{"prefixed": false}'`,
      );
      const error = await refusedResume(fakeNominatim(FIVE_VILLAGES));
      expect(error.message).toContain(
        "\n  the checkpoint was saved by an earlier osm-transliterator run without --prefixed, " +
          "which wrote plain name:<lang> keys; this version writes only name:<lang>:x-translit\n",
      );
      const withOtherFlags = await rejection(
        run({ ...runOptions(), includePoi: true }, depsFor(postgres, fakeNominatim(FIVE_VILLAGES))),
      );
      expect(withOtherFlags.message).toContain("without --prefixed");
      expect(withOtherFlags.message).not.toContain("different flags");
      expect(exitCodeFor(withOtherFlags)).toBe(1);
    });

    it("stops at the next checkpoint when Nominatim's data changes during the run, and resumes once it is back", async () => {
      await seed(FIVE_VILLAGES);
      let dataDate = NOMINATIM_SETUP_DATA_DATE;
      const changing = fakeNominatim(FIVE_VILLAGES, { dataDate: () => dataDate });
      const changed = afterSaving(postgres, "N2", () => {
        dataDate = "2026-12-05T03:00:00+00:00";
      });
      const error = await rejection(run(runOptions(), depsFor(changed, changing)));
      expect(error.message).toMatch(/^features and Nominatim hold data of different dates/);
      expect(exitCodeFor(error)).toBe(1);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);

      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, nominatim));
      expect(summary.resumed).toBe(true);
      expect(nominatim.calls).toEqual(["N3", "N4", "N5"]);
    });

    it("does not delete the checkpoint when the data changed after the last one", async () => {
      await seed(FIVE_VILLAGES);
      let dataDate = NOMINATIM_SETUP_DATA_DATE;
      const changing = fakeNominatim(FIVE_VILLAGES, { dataDate: () => dataDate });
      const changed = afterSaving(postgres, "N4", () => {
        dataDate = "2026-12-05T03:00:00+00:00";
      });
      await rejection(run(runOptions(), depsFor(changed, changing)));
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
        const nominatim = fakeNominatim(FIVE_VILLAGES);
        const error = await rejection(run(runOptions(), depsFor(postgres, nominatim)));
        expect(error.message).toBe(
          `Another osm-transliterator run or export is already working on this database (PostgreSQL backend pid ${rows[0].pid}). ` +
            "A run needs the database to itself, and an export cannot start while a run is going: " +
            "wait for it to finish, or stop it, then rerun.",
        );
        expect(exitCodeFor(error)).toBe(1);
        expect(nominatim.calls).toEqual([]);
        expect(await checkpointTableExists(db.client)).toBe(false);
      } finally {
        await other.end();
      }
      const summary = await run(runOptions(), depsFor(postgres, fakeNominatim(FIVE_VILLAGES)));
      expect(summary.resumed).toBe(false);
    });

    it("refuses to start while an export holds the lock", async () => {
      await seed(FIVE_VILLAGES);
      const exporting = await postgres.lockExport();
      expect(exporting.acquired).toBe(true);
      try {
        const nominatim = fakeNominatim(FIVE_VILLAGES);
        const error = await rejection(run(runOptions(), depsFor(postgres, nominatim)));
        expect(error.message).toMatch(
          /^Another osm-transliterator run or export is already working on this database \(PostgreSQL backend pid \d+\)\./,
        );
        expect(nominatim.calls).toEqual([]);
      } finally {
        if (exporting.acquired) await exporting.release();
      }
      const summary = await run(runOptions(), depsFor(postgres, fakeNominatim(FIVE_VILLAGES)));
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
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, nominatim));
      expect(summary.resumed).toBe(true);
      expect(nominatim.calls).toEqual(["N3", "N4", "N5"]);
    });

    const killLock = () =>
      db.client.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks
          WHERE locktype = 'advisory' AND granted AND database = ${THIS_DATABASE}`,
      );

    it("stops at its next write when the lock's connection is lost (exit 3)", async () => {
      await seed(FIVE_VILLAGES);
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const error = await rejection(
        run(runOptions(), depsFor(afterSaving(postgres, "N2", killLock), nominatim)),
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
          depsFor(afterSaving(postgres, "N2", killLock), fakeNominatim(FIVE_VILLAGES), {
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
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const error = await rejection(run(runOptions(), depsFor(postgres, nominatim)));
      await client.query("ROLLBACK");
      expect(error.message).toMatch(/^Another session is writing to features/);
      expect(error.message).toContain(`\n  pid ${pid} (`);
      expect(exitCodeFor(error)).toBe(1);
      expect(nominatim.calls).toEqual([]);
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
        run(runOptions(), depsFor(writing, fakeNominatim(FIVE_VILLAGES))),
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

      const summary = await run(runOptions(), depsFor(postgres, fakeNominatim(FIVE_VILLAGES)));
      expect(summary.resumed).toBe(true);
      const after = await readAllTags(db.client);
      expect(after.N5["name:de"]).toBe("Fairfield-Ost");
      expect(after.N5["name:de:x-translit"]).toBeUndefined();
      expect(Object.keys(after.N3)).toEqual(expect.arrayContaining(MARKERS));
    });
  });

  describe("failures", () => {
    it("stops on a failed Nominatim call, names the feature and keeps the checkpoint", async () => {
      await seed(FIVE_VILLAGES);
      const failing = fakeNominatim(FIVE_VILLAGES, { failOnCall: 4 });
      const error = await rejection(run(runOptions(), depsFor(postgres, failing)));
      expect(error.message).toBe(
        "N4: Nominatim GET http://nominatim.test/reverse: HTTP 503: unavailable",
      );
      expect(failing.calls).toEqual(["N1", "N2", "N3", "N4", "N5"]);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);

      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, nominatim));
      expect(nominatim.calls).toEqual(["N3", "N4", "N5"]);
      expect(summary.resumed).toBe(true);
    });

    it("stops when planFeature throws, naming the feature", async () => {
      await seed(FIVE_VILLAGES);
      vi.mocked(pipeline.planFeature).mockImplementationOnce(() => {
        throw new Error("broken feature");
      });
      const error = await rejection(
        run(runOptions(), depsFor(postgres, fakeNominatim(FIVE_VILLAGES))),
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
      const deps = depsFor(postgres, fakeNominatim(features), {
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
      const clean = await run(runOptions(), depsFor(postgres, fakeNominatim(features)));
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
          depsFor(breaking, fakeNominatim(FIVE_VILLAGES), {
            getTransliterate: () => transliterate,
          }),
        ),
      );
      expect(error).toBe(unavailable);
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);

      const restart = fakeNominatim(FIVE_VILLAGES);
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
        depsFor(recording, fakeNominatim(features, { locations: { N2: nowhere, N4: nowhere } }), {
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
    const nominatimFor = (options: FakeNominatimOptions = {}) =>
      fakeNominatim(features, {
        locations: { N2: nowhere, N4: nowhere },
        ignoreCountryOnEveryCall: true,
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
      return withoutRunState(await run(runOptions(), depsFor(postgres, nominatimFor())));
    };

    it("saves the counts up to the saved position", async () => {
      await seed(features);
      await rejection(run(runOptions(), depsFor(postgres, nominatimFor({ failOnCall: 4 }))));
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
      await rejection(run(runOptions(), depsFor(postgres, nominatimFor({ failOnCall: 4 }))));
      const resumed = await run(runOptions(), depsFor(postgres, nominatimFor()));
      expect(resumed.resumed).toBe(true);
      expect(withoutRunState(resumed)).toStrictEqual(await uninterrupted());
    });
  });

  describe("a stop signal", () => {
    const stopReason = new Error("Stopped by SIGINT");

    const stopWhenPlanned = (id: string, stop: AbortController) =>
      whenPlanned(id, () => stop.abort(stopReason));

    const settleAfterPlanning = (id: string, settle: () => void) => {
      let planned: () => void = () => undefined;
      const plannedBefore = new Promise<void>(resolve => {
        planned = resolve;
      });
      whenPlanned(id, () => planned());
      return async () => {
        await plannedBefore;
        await new Promise(resolve => setTimeout(resolve, 20));
        settle();
      };
    };

    it("stops after the current feature, saving its position and the counts, and the rerun resumes after it", async () => {
      await seed(FIVE_VILLAGES);
      const stop = new AbortController();
      stopWhenPlanned("N3", stop);
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const stopped = await run(
        runOptions(),
        depsFor(postgres, nominatim, { stopSignal: stop.signal }),
      );
      expect(vi.mocked(pipeline.planFeature)).toHaveBeenCalledTimes(3);
      expect(stopped).toMatchObject({ stopped: true, resumed: false, processed: 3 });
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N3" }]);
      expect(Object.keys((await readAllTags(db.client)).N3)).toEqual(
        expect.arrayContaining(MARKERS),
      );
      expect(formatSummary(stopped).split("\n")[0]).toMatch(/^Stopped before the end/);

      vi.mocked(pipeline.planFeature).mockImplementation(actualPlanFeature);
      const nominatimAfter = fakeNominatim(FIVE_VILLAGES);
      const resumed = await run(runOptions(), depsFor(postgres, nominatimAfter));
      expect(nominatimAfter.calls).toEqual(["N4", "N5"]);
      expect(resumed).toMatchObject({ stopped: false, resumed: true, processed: 5 });
      expect(await readCheckpointRows(db.client)).toEqual([]);

      await resetDatabase(db.client);
      await seed(FIVE_VILLAGES);
      const whole = await run(runOptions(), depsFor(postgres, fakeNominatim(FIVE_VILLAGES)));
      expect(resumed.totals).toStrictEqual(whole.totals);
      expect(resumed.skips).toStrictEqual(whole.skips);
    });

    it("drops the features located ahead, their ignored entries included", async () => {
      await seed(FIVE_VILLAGES);
      const stop = new AbortController();
      stopWhenPlanned("N2", stop);
      const nominatim = fakeNominatim(FIVE_VILLAGES, { ignoreCountryOnEveryCall: true });
      const stopped = await run(
        runOptions({ batchSize: 10 }),
        depsFor(postgres, nominatim, { stopSignal: stop.signal }),
      );
      expect(nominatim.calls).toEqual(["N1", "N2", "N3", "N4", "N5"]);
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

    it("drops the feature whose Nominatim call the stop ended, and saves the one before it", async () => {
      await seed(FIVE_VILLAGES);
      const stop = new AbortController();
      const stopAfterN2 = settleAfterPlanning("N2", () => stop.abort(stopReason));
      const nominatim = fakeNominatim(FIVE_VILLAGES, {
        onLocate: async id => {
          if (id !== "N3") return;
          await stopAfterN2();
          throw stopReason;
        },
      });
      const stopped = await run(
        runOptions({ batchSize: 3 }),
        depsFor(postgres, nominatim, { stopSignal: stop.signal }),
      );
      expect(stopped).toMatchObject({ stopped: true, processed: 2 });
      expect(await readCheckpointRows(db.client)).toMatchObject([{ position: "N2" }]);
      const tags = await readAllTags(db.client);
      expect(Object.keys(tags.N2)).toEqual(
        expect.arrayContaining(["name:de:x-translit", "name:lt:x-translit"]),
      );
      expect(Object.keys(tags.N3)).toEqual(["name", "place"]);
    });

    it("still stops on another error in a Nominatim call, even after a stop", async () => {
      await seed(FIVE_VILLAGES);
      const stop = new AbortController();
      const stopAfterN2 = settleAfterPlanning("N2", () => stop.abort(stopReason));
      const nominatim = fakeNominatim(FIVE_VILLAGES, {
        onLocate: async id => {
          if (id !== "N3") return;
          await stopAfterN2();
          throw new Error("HTTP 400");
        },
      });
      const error = await rejection(
        run(runOptions(), depsFor(postgres, nominatim, { stopSignal: stop.signal })),
      );
      expect(error.message).toBe("N3: HTTP 400");
    });

    it("processes no feature, asks Nominatim nothing and saves nothing when it comes before the first one", async () => {
      await seed(FIVE_VILLAGES);
      const stop = new AbortController();
      stop.abort(stopReason);
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const stopped = await run(
        runOptions(),
        depsFor(postgres, nominatim, { stopSignal: stop.signal }),
      );
      expect(nominatim.calls).toEqual([]);
      expect(stopped).toMatchObject({ stopped: true, resumed: false, processed: 0 });
      expect(await readCheckpointRows(db.client)).toEqual([]);
    });

    it("keeps a saved position and its counts when it comes before the first feature of a resume", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const saved = await db.client.query(`SELECT * FROM osm_transliterator_checkpoint`);
      const stop = new AbortController();
      stop.abort(stopReason);
      const stopped = await run(
        runOptions(),
        depsFor(postgres, fakeNominatim(FIVE_VILLAGES), { stopSignal: stop.signal }),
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
        depsFor(postgres, fakeNominatim(FIVE_VILLAGES), { stopSignal: stop.signal }),
      );
      expect(summary).toMatchObject({ stopped: false, processed: 5 });
      expect(await readCheckpointRows(db.client)).toEqual([]);
    });
  });

  describe("progress lines", () => {
    const clockedDeps = (
      nominatim: ReturnType<typeof fakeNominatim>,
      count: RunDeps["postgres"]["countFeatures"] = async () => 5,
    ) => {
      let time = 1_000_000;
      const lines: string[] = [];
      const deps = depsFor({ ...postgres, countFeatures: count }, nominatim, {
        now: () => (time += 10_000),
        progress: line => lines.push(line),
      });
      return { deps, lines };
    };

    const oneBatch = () => runOptions({ batchSize: 500 });

    const slowlyTransliterated = (
      features: SeedFeature[],
      takes: () => Promise<void>,
    ): { deps: RunDeps; lines: string[] } => {
      let time = 1_000_000;
      const lines: string[] = [];
      const deps = depsFor(postgres, fakeNominatim(features), {
        now: () => time,
        progress: line => lines.push(line),
        getTransliterate: () => async (texts, options) => {
          await takes();
          time += 20_000;
          return libraryTransliterateFunction(texts, options);
        },
      });
      return { deps, lines };
    };

    const SEVEN_VILLAGES = [...FIVE_VILLAGES, village(6, "Westwood"), village(7, "Eastgate")];

    it("go out every 30 seconds with the total, the rate and the time left", async () => {
      await seed(SEVEN_VILLAGES);
      const { deps, lines } = clockedDeps(fakeNominatim(SEVEN_VILLAGES), async () => 7);
      await run(oneBatch(), deps);
      expect(lines).toEqual([
        "Progress: 3 of 7 features (42.8%), 0.1 features/second, about 1 min left",
        "Progress: 6 of 7 features (85.7%), 0.1 features/second, less than a minute left",
      ]);
      expect(deps.warnings).toEqual([]);
    });

    it("count the features done before a resume as done", async () => {
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const { deps, lines } = clockedDeps(fakeNominatim(FIVE_VILLAGES));
      await run(oneBatch(), deps);
      expect(lines).toEqual([
        "Progress: 5 of 5 features (100.0%), 0.1 features/second, less than a minute left",
      ]);
    });

    it("go on without a total when the count fails, after a line that says so", async () => {
      await seed(FIVE_VILLAGES);
      const { deps, lines } = clockedDeps(fakeNominatim(FIVE_VILLAGES), async () => {
        throw new Error("canceling statement due to lock timeout");
      });
      await run(oneBatch(), deps);
      expect(lines).toEqual([
        "Progress: could not count the features in scope, so the progress lines give no total: canceling statement due to lock timeout",
        "Progress: 3 features done, 0.1 features/second",
      ]);
    });

    it("say the count is still going, and the run ends it when it finishes first", async () => {
      await seed(FIVE_VILLAGES);
      const signals: AbortSignal[] = [];
      const { deps, lines } = clockedDeps(
        fakeNominatim(FIVE_VILLAGES),
        ({ signal }) =>
          new Promise((_, reject) => {
            if (signal) signals.push(signal);
            signal?.addEventListener("abort", () => reject(signal.reason));
          }),
      );
      const summary = await run(oneBatch(), deps);
      expect(summary.processed).toBe(5);
      expect(lines).toEqual([
        "Progress: 3 features done (still counting the features in scope), 0.1 features/second",
      ]);
      expect(signals.map(signal => signal.aborted)).toEqual([true]);
    });

    it("say when transliteration held the run up at --concurrency 1, and suggest 2", async () => {
      await seed(SEVEN_VILLAGES);
      const { deps, lines } = slowlyTransliterated(SEVEN_VILLAGES, async () => undefined);
      await run(runOptions({ concurrency: 1 }), deps);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).toMatch(
          /\d features\/second.* \(transliteration held it up 100% of the time: try --concurrency 2\)$/,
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
          /\d features\/second.* \(transliteration held it up 100% of the time: try --concurrency 3\)$/,
        );
      }
    });

    it("count the features in scope with the run's --include-poi", async () => {
      await seed(FIVE_VILLAGES);
      const asked: boolean[] = [];
      const { deps } = clockedDeps(fakeNominatim(FIVE_VILLAGES), async ({ includePoi }) => {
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
        depsFor(postgres, fakeNominatim(features, { locations })),
      );
      expect(summary.totals).toEqual({ de: 0, lt: 0, ru: 0 });
      expect(formatSummary(summary)).toContain(
        "Names filled per language:\n  de: 0\n  lt: 0\n  ru: 0\nSkipped:",
      );

      await resetDatabase(db.client);
      await seed(features);
      const all = await run(
        runOptions({ targetLangs: undefined }),
        depsFor(postgres, fakeNominatim(features, { locations })),
      );
      expect(Object.keys(all.totals).sort()).toEqual([...SUPPORTED_LANGUAGES].sort());
      expect(Object.values(all.totals).every(count => count === 0)).toBe(true);
    });

    it("add the engine's real row counts to the target languages", async () => {
      const features = [village(1, "Lakeview"), village(2, "Oakridge", { "name:de": "Oakridge" })];
      await seed(features);
      const summary = await run(runOptions(), depsFor(postgres, fakeNominatim(features)));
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

      const first = await run(options, depsFor(postgres, fakeNominatim(features, { locations })));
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
      const nominatim = fakeNominatim(features, { locations });
      const second = await run(options, depsFor(recording, nominatim));
      expect(second.resumed).toBe(false);
      expect(nominatim.calls).toEqual(["N1", "N2", "N3", "N4", "N5", "N6", "N7"]);
      expect(writes).toEqual([]);
      expect(second.totals).toEqual({ de: 0, en: 0, lt: 0, ru: 0, sr: 0 });
      expect(await readAllTags(db.client)).toEqual(afterFirst);
      expect(await readCheckpointRows(db.client)).toEqual([]);
    });
  });

  describe("features without coordinates", () => {
    it("are never sent to Nominatim and get an empty chain, and a boundary still uses its own default_language", async () => {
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
      const nominatim = fakeNominatim(features);
      await run(runOptions({ targetLangs: ["de", "lt"] }), depsFor(postgres, nominatim));

      expect(nominatim.calls).toEqual([]);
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
          const id = `${position.osmType}${position.osmId}`;
          positions.push(id);
          await checkUpTo(features.findIndex(f => `${f.osmType}${f.osmId}` === id) + 1);
          return postgres.saveCheckpoint(position, flags, inputs, counts);
        },
        deleteCheckpoint: async () => {
          positions.push("end");
          await checkUpTo(features.length);
          return postgres.deleteCheckpoint();
        },
      };
      await run(options, depsFor(checking, fakeNominatim(features, { locations })));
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
          events.push(`save ${position.osmType}${position.osmId}`);
          return postgres.saveCheckpoint(position, ...rest);
        },
        deleteCheckpoint: async () => {
          events.push("delete");
          return postgres.deleteCheckpoint();
        },
      };
      const summary = await run(runOptions(), depsFor(recording, fakeNominatim(FIVE_VILLAGES)));
      expect(events).toEqual([
        "write N1,N2",
        "save N2",
        "write N3,N4",
        "save N4",
        "write N5",
        "delete",
      ]);
      expect(summary.totals).toEqual({ de: 5, lt: 5, ru: 5 });
    });

    it(`keeps ${NOMINATIM_LOOKUPS_IN_FLIGHT} Nominatim lookups in flight and processes the features in order`, async () => {
      const features = villages(20);
      await seed(features);
      let inFlight = 0;
      let most = 0;
      const nominatim = fakeNominatim(features, {
        onLocate: async () => {
          inFlight++;
          most = Math.max(most, inFlight);
          await new Promise(resolve => setTimeout(resolve, 5));
          inFlight--;
        },
      });
      const summary = await run(runOptions({ batchSize: 4 }), depsFor(postgres, nominatim));
      expect(most).toBe(NOMINATIM_LOOKUPS_IN_FLIGHT);
      expect(nominatim.calls).toEqual(features.map(feature => `N${feature.osmId}`));
      expect(
        vi.mocked(pipeline.planFeature).mock.calls.map(([feature]) => `N${feature.osmId}`),
      ).toEqual(features.map(feature => `N${feature.osmId}`));
      expect(summary.processed).toBe(20);
    });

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
      const summary = await run(runOptions(), depsFor(slow, fakeNominatim(features)));
      expect(summary).toMatchObject({ stopped: false, processed: 6 });
      expect(writes).toBe(3);
    });
  });

  describe("ignored boundary entries", () => {
    it("adds up each feature's ignored entries in the summary and prints them", async () => {
      await seed(FIVE_VILLAGES);
      const nominatim = fakeNominatim(FIVE_VILLAGES, {
        ignored: { N1: ["country", "6"], N2: ["6", "country"], N4: ["country"] },
      });
      const summary = await run(runOptions(), depsFor(postgres, nominatim));
      expect(summary.ignoredEntries).toEqual({ "6": 2, country: 3 });
      const lines = formatSummary(summary).split("\n");
      expect(lines.find(text => text.includes("admin_level"))).toMatch(/per admin_level: 6: 2$/);
      expect(lines).toContain("Features without a country boundary: 3");
    });

    it("prints no such lines when there are none", async () => {
      await seed(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, fakeNominatim(FIVE_VILLAGES)));
      expect(summary.ignoredEntries).toEqual({});
      expect(formatSummary(summary)).not.toContain("admin_level");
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
  const NOMINATIM_URL = "http://nominatim.test";

  const json = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });

  const fakeFetch = (log: string[], killOnB = false): Fetch => {
    const placeOf = (lat: string | null) => (Number(lat) === A.point?.lat ? "A" : "B");
    return async url => {
      log.push(url);
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/reverse") {
        const place = placeOf(searchParams.get("lat"));
        if (killOnB && place === "B") throw new Error("killed");
        if (searchParams.get("zoom") === "3") {
          const code = place === "A" ? "ca" : "us";
          return json({
            place_id: 9000,
            category: "boundary",
            type: "administrative",
            address: { country_code: code },
          });
        }
        return json({ place_id: place === "A" ? 101 : 102 });
      }
      if (pathname === "/details") {
        const placeId = Number(searchParams.get("place_id"));
        return json({
          place_id: placeId,
          country_code: "ca",
          address: [
            { class: "place", type: "village", rank_address: 16, isaddress: true },
            {
              class: "boundary",
              type: "administrative",
              osm_type: "R",
              osm_id: placeId + 5000,
              admin_level: 8,
              rank_address: 16,
              isaddress: true,
            },
            {
              class: "boundary",
              type: "administrative",
              admin_level: 2,
              rank_address: 4,
              isaddress: true,
            },
          ],
        });
      }
      if (pathname === "/status") {
        return json({ status: 0, message: "OK", data_updated: NOMINATIM_SETUP_DATA_DATE });
      }
      if (pathname === "/lookup") {
        const ids = (searchParams.get("osm_ids") ?? "").split(",");
        return json(
          ids.map(id => ({ osm_type: "relation", osm_id: Number(id.slice(1)), extratags: {} })),
        );
      }
      return { status: 404, text: async () => "not found" };
    };
  };

  const depsWith = (postgres: PostgresAdapter, fetch: Fetch): RunDeps => ({
    nominatim: createNominatimAdapter({
      nominatimUrl: NOMINATIM_URL,
      findCountryBoundary: postgres.findCountryBoundary,
      fetch,
      retryDelaysMs: [],
    }),
    postgres,
    installedPackages: INSTALLED_PACKAGES,
    getTransliterate: () => libraryTransliterateFunction,
    warn: () => undefined,
  });

  it("gives B the same tags with and without a restart after A's checkpoint", async () => {
    const options = runOptions({ targetLangs: undefined, batchSize: 1 });

    const straight = await databases.create("straight");
    await insertFeatures(straight.client, FEATURES);
    const straightPostgres = postgresFor(straight);
    const straightLog: string[] = [];
    await run(options, depsWith(straightPostgres, fakeFetch(straightLog)));

    const restarted = await databases.create("restarted");
    await insertFeatures(restarted.client, FEATURES);
    const restartedPostgres = postgresFor(restarted);
    const killedLog: string[] = [];
    const error = await rejection(
      run(options, depsWith(restartedPostgres, fakeFetch(killedLog, true))),
    );
    expect(error.message).toMatch(/^N2: .*killed/);
    expect(await readCheckpointRows(restarted.client)).toMatchObject([{ position: "N1" }]);
    const restartLog: string[] = [];
    const summary = await run(options, depsWith(restartedPostgres, fakeFetch(restartLog)));
    expect(summary.resumed).toBe(true);

    const straightTags = await readAllTags(straight.client);
    const restartedTags = await readAllTags(restarted.client);
    expect(restartedTags.N2).toEqual(straightTags.N2);
    expect(restartedTags).toEqual(straightTags);
    for (const tags of [straightTags, restartedTags]) {
      expect(tags.N2["name:lt:x-translit"]).toBeDefined();
      expect(tags.N2["name:lt:x-translit"]).not.toBe(tags.N2.name);
    }
    for (const url of [...straightLog, ...killedLog, ...restartLog]) {
      expect(url).not.toContain("zoom=3");
    }
  });
});
