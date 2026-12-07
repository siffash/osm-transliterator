import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkpointTableExists,
  insertFeatures,
  readAllTags,
  readCheckpointRows,
  resetDatabase,
  type SeedFeature,
  type ThrowawayDatabase,
  throwawayDatabases,
} from "../test/throwaway-db";
import { createNominatimAdapter, type Fetch } from "./adapter/nominatim";
import { createPostgresAdapter, type PostgresAdapter } from "./adapter/postgres";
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

const databases = throwawayDatabases("osmt_main");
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
  ignored?: Record<string, number>;
  onLocate?: (id: string) => void;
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
  return {
    calls,
    locate: async (lat: number, lon: number): Promise<FeatureLocation> => {
      const id = byPoint.get(`${lat},${lon}`) ?? `unknown point ${lat},${lon}`;
      calls.push(id);
      options.onLocate?.(id);
      if (options.failOnCall === calls.length) {
        throw new Error("Nominatim GET http://nominatim.test/reverse: HTTP 503: unavailable");
      }
      return options.locations?.[id] ?? CANADA_EN;
    },
    ignoredEntryCounts: () => ({ ...options.ignored }),
  };
};

const runOptions = (extra: Partial<RunOptions> = {}): RunOptions => ({
  includePoi: false,
  prefixed: false,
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
      if (calls === failOnCall) throw new Error(`${batch.key} (2 entries): connection lost`);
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
      const killed = failingWriteOnCall(postgres, 5);
      const error = await rejection(
        run(runOptions(), depsFor(killed, fakeNominatim(FIVE_VILLAGES))),
      );
      expect(error.message).toMatch(/^name:[a-z]+ \(2 entries\): connection lost$/);
      expect(await readCheckpointRows(db.client)).toEqual([
        {
          position: "N2",
          flags: { includePoi: false, prefixed: false, targetLangs: ["de", "lt", "ru"] },
        },
      ]);

      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, nominatim));
      expect(nominatim.calls).toEqual(["N3", "N4", "N5"]);
      expect(summary.resumed).toBe(true);
      expect(await readCheckpointRows(db.client)).toEqual([]);
      const tags = await readAllTags(db.client);
      for (const id of ["N1", "N2", "N3", "N4", "N5"]) {
        expect(Object.keys(tags[id])).toEqual(
          expect.arrayContaining(["name:de", "name:lt", "name:ru"]),
        );
      }
    });

    it.each([
      [
        "--target-langs",
        runOptions({ targetLangs: ["de", "lt"] }),
        runOptions({ targetLangs: ["de", "ru"] }),
        "no --include-poi, --target-langs de,lt, no --prefixed",
        "no --include-poi, --target-langs de,ru, no --prefixed",
      ],
      [
        "--target-langs left out",
        runOptions({ targetLangs: ["de", "lt"] }),
        runOptions({ targetLangs: undefined }),
        "no --include-poi, --target-langs de,lt, no --prefixed",
        "no --include-poi, no --target-langs (all 52), no --prefixed",
      ],
      [
        "--prefixed",
        runOptions(),
        runOptions({ prefixed: true }),
        "no --include-poi, --target-langs de,lt,ru, no --prefixed",
        "no --include-poi, --target-langs de,lt,ru, --prefixed",
      ],
      [
        "--include-poi",
        runOptions(),
        runOptions({ includePoi: true }),
        "no --include-poi, --target-langs de,lt,ru, no --prefixed",
        "--include-poi, --target-langs de,lt,ru, no --prefixed",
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
         VALUES ('N', 2, '{"includePoi": false, "prefixed": false, "targetLangs": "de,lt,ru"}')`,
      );
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const error = await rejection(run(runOptions(), depsFor(postgres, nominatim)));
      expect(error.message).toMatch(/different flags/);
      expect(error.message).toContain('--target-langs "de,lt,ru"');
      expect(nominatim.calls).toEqual([]);
    });

    it("resumes from a stored row whose flags match", async () => {
      await seed(FIVE_VILLAGES);
      await postgres.createCheckpointTable();
      await db.client.query(
        `INSERT INTO osm_transliterator_checkpoint (osm_type, osm_id, flags)
         VALUES ('N', 3, '{"targetLangs": ["de", "lt", "ru"], "prefixed": false, "includePoi": false}')`,
      );
      const nominatim = fakeNominatim(FIVE_VILLAGES);
      const summary = await run(runOptions(), depsFor(postgres, nominatim));
      expect(summary.resumed).toBe(true);
      expect(nominatim.calls).toEqual(["N4", "N5"]);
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
      expect(formatSummary(fresh)).toMatch(/^Names filled per language:/);

      await resetDatabase(db.client);
      await seed(FIVE_VILLAGES);
      await killAfterSecondFeature(runOptions());
      const resumed = await run(runOptions(), depsFor(postgres, fakeNominatim(FIVE_VILLAGES)));
      expect(resumed.resumed).toBe(true);
      expect(formatSummary(resumed).split("\n")[0]).toBe(RESUMED_NOTE);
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
      expect(failing.calls).toEqual(["N1", "N2", "N3", "N4"]);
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
      expect(Object.keys(tags.N2)).toEqual(expect.arrayContaining(["name:de", "name:ru"]));
      expect(tags.N2["name:lt"]).toBeUndefined();
      for (const id of ["N1", "N3"]) {
        expect(Object.keys(tags[id])).toEqual(
          expect.arrayContaining(["name:de", "name:lt", "name:ru"]),
        );
      }
      expect(summary.skips.transliterationError).toBe(1);
      expect(summary.transliterationErrorsByPair).toEqual({ "en->lt": 1 });
      expect(summary.totals).toEqual({ de: 3, lt: 2, ru: 3 });
      expect(formatSummary(summary)).toContain(
        "Transliteration errors per language pair:\n  en->lt: 1\n",
      );
      expect(formatSummary(summary)).toContain("  transliteration error: 1\n");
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
      const nominatim = fakeNominatim(FIVE_VILLAGES, {
        onLocate: id => {
          if (id === "N4") broken = true;
        },
      });
      const error = await rejection(
        run(runOptions(), depsFor(postgres, nominatim, { getTransliterate: () => transliterate })),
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
      expect(formatSummary(summary)).toContain("  no usable source (whole feature): 2\n");
      expect(formatSummary(summary)).toContain("  empty transliteration result: 1\n");
      const written = new Set(
        writes.flatMap(batch => batch.entries.map(e => `${e.osmType}${e.osmId}`)),
      );
      expect(written.has("N2")).toBe(false);
      expect(written.has("N4")).toBe(false);
      const tags = await readAllTags(db.client);
      expect(tags.N3["name:ru"]).toBeUndefined();
      expect(tags.N1["name:ru"]).toBeDefined();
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
        "Names filled per language:\n  de: 0\n  lt: 0\n  ru: 0\nSkips:",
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
      expect(afterFirst.N6["name:en"]).toBe("Maplewood");
      expect(afterFirst.N6["name:lt"]).toBeDefined();
      expect(afterFirst.N6["name:sr"]).toBeDefined();
      expect(afterFirst.N7["name:ru"]).toBe("София");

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
      expect(tags.R5["name:lt"]).toBe("Lakevjev");
      expect(tags.R5["name:de"]).toBe("Lakeview");
      expect(tags.N1["name:de"]).toBe("Lakeview");
      expect(tags.N1["name:lt"]).toBe("Leikviu");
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
      const planOptions = { prefixed: options.prefixed, targetLangs: options.targetLangs };
      const directWritesOf = (index: number) => {
        const { osmType, osmId, tags } = features[index];
        return pipeline.planFeature(
          { osmType, osmId, tags },
          locations[`${osmType}${osmId}`] ?? CANADA_EN,
          planOptions,
        ).directWrites;
      };
      const expected = features.map((_, index) => directWritesOf(index));
      expect(expected.map(writes => writes.length)).toEqual([0, 0, 1, 0, 0, 2, 2]);
      expect(expected.flat().map(write => write.key)).toEqual(
        expect.arrayContaining(["name:en", "name:sr", "name:sr-Cyrl"]),
      );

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
        saveCheckpoint: async (position, flags) => {
          const id = `${position.osmType}${position.osmId}`;
          positions.push(id);
          await checkUpTo(features.findIndex(f => `${f.osmType}${f.osmId}` === id) + 1);
          return postgres.saveCheckpoint(position, flags);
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

  describe("ignored boundary entries", () => {
    it("carries the Nominatim adapter's counts into the summary and prints them on one line", async () => {
      await seed(FIVE_VILLAGES);
      const nominatim = fakeNominatim(FIVE_VILLAGES, { ignored: { country: 3, "6": 2 } });
      const summary = await run(runOptions(), depsFor(postgres, nominatim));
      expect(summary.ignoredEntries).toEqual({ "6": 2, country: 3 });
      const lines = formatSummary(summary).split("\n");
      const line = lines.find(text => text.includes("admin_level"));
      expect(line).toBeDefined();
      expect(line).toContain("6: 2");
      expect(line).toContain("country: 3");
    });

    it("prints no such line when there are none", async () => {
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
    getTransliterate: () => libraryTransliterateFunction,
    warn: () => undefined,
  });

  it("gives B the same tags with and without a restart after A's checkpoint", async () => {
    const options = runOptions({ prefixed: true, targetLangs: undefined, batchSize: 1 });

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
