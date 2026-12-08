import { type Language, transliterate as libraryTransliterate } from "transliterate-any-to-any";
import { afterEach, describe, expect, it } from "vitest";
import type { Fill } from "../core/gap-analyzer";
import {
  createTransliterationEngine,
  type FeaturePlan,
  type Transliterate,
  type TransliterateOptions,
  TransliteratorUnavailableError,
  type WriteBatch,
} from "../core/transliteration-engine";
import type { FeatureRow, PostgresAdapter } from "./postgres";
import { NOMINATIM_SETUP_DATA_DATE, SETUP_DATA_DATE } from "../../test/throwaway-db";
import { run, type RunDeps } from "../main";
import {
  createTransliterationPool,
  type TransliterationPool,
  type TransliterationPoolOptions,
} from "./transliteration-pool";

const BUILT_WORKER = new URL("../../dist/transliteration-worker.mjs", import.meta.url);
const THROWING_WORKER = new URL("../../test/fixtures/workers/throws-for-text.mjs", import.meta.url);
const EXITING_WORKER = new URL("../../test/fixtures/workers/exits-on-text.mjs", import.meta.url);
const MISSING_WORKER = new URL("../../test/fixtures/workers/no-such-worker.mjs", import.meta.url);
const FAILING_TEXT = "Brokenville";
const EXIT_TEXT = "Crashtown";
const TEST_TIMEOUT_MS = 30_000;

const pools: TransliterationPool[] = [];

const startPool = (options: Partial<TransliterationPoolOptions> = {}): TransliterationPool => {
  const pool = createTransliterationPool({ concurrency: 2, workerPath: BUILT_WORKER, ...options });
  pools.push(pool);
  return pool;
};

afterEach(async () => {
  await Promise.all(pools.splice(0).map(pool => pool.close()));
});

const EN_TO_RU: TransliterateOptions = { from: "en", to: "ru", spelling: "established" };

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const rejection = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the promise to reject");
};

const fill = (osmId: number, fromLanguage: Language, toLanguage: Language, text: string): Fill => ({
  osmType: "N",
  osmId,
  fromLanguage,
  toLanguage,
  text,
  key: `name:${toLanguage}:x-translit`,
});

const plan = (fills: Fill[]): FeaturePlan => ({ fills, directWrites: [] });

type Recorded = { texts: string[]; options: TransliterateOptions };

const recording = (transliterate: Transliterate) => {
  const calls: Recorded[] = [];
  const wrapped: Transliterate = (texts, options) => {
    calls.push({ texts: [...texts], options: { ...options } });
    return transliterate(texts, options);
  };
  return { calls, transliterate: wrapped };
};

const keyCounts = (batch: WriteBatch): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const entry of batch.entries) {
    for (const key of Object.keys(entry.tags)) counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
};

const recordingWrite = () => {
  const batches: WriteBatch[] = [];
  const write = async (batch: WriteBatch) => {
    batches.push(batch);
    return keyCounts(batch);
  };
  return { batches, write };
};

describe("the pool-backed transliterate", () => {
  it(
    "returns the library's results in input order, with several batches in flight",
    async () => {
      const pool = startPool();
      const cases: { texts: string[]; options: TransliterateOptions }[] = [
        {
          texts: ["成都", "北京", "上海"],
          options: { from: "zh", to: "de", spelling: "established" },
        },
        {
          texts: ["成都", "北京", "上海"],
          options: { from: "zh", to: "de", spelling: "orthographic" },
        },
        {
          texts: ["成都", "北京", "上海"],
          options: { from: "zh", to: "de" } as TransliterateOptions,
        },
        { texts: ["Lakeview", "Springfield", "Riverside", "Oakwood"], options: EN_TO_RU },
        {
          texts: ["Lakeview", "Springfield", "Riverside", "Oakwood"],
          options: { from: "en", to: "ka", spelling: "established" },
        },
        {
          texts: ["Москва", "Санкт-Петербург"],
          options: { from: "ru", to: "en", spelling: "established" },
        },
        { texts: ["Oakwood"], options: EN_TO_RU },
      ];
      const expected = await Promise.all(
        cases.map(({ texts, options }) => libraryTransliterate([...texts], options)),
      );
      const actual = await Promise.all(
        [...cases, ...cases].map(({ texts, options }) => pool.transliterate(texts, options)),
      );
      expect(actual).toEqual([...expected, ...expected]);
      expect(actual[0][0]).toBe("Chengdu");
      expect(actual[1][0]).toBe("Tschengdu");
      expect(actual[2][0]).toBe("Tschengdu");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "rejects with an ordinary error when the library throws in the real worker, and goes on",
    async () => {
      const pool = startPool();
      const error = await rejection(
        pool.transliterate(["Lakeview"], {
          from: "xx",
          to: "ru",
        } as unknown as TransliterateOptions),
      );
      expect(error).not.toBeInstanceOf(TransliteratorUnavailableError);
      expect(error.message).toMatch(/Unsupported source language/);
      expect(await pool.transliterate(["Lakeview"], EN_TO_RU)).toEqual(["Лейквью"]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "rejects calls after close() with a TransliteratorUnavailableError",
    async () => {
      const pool = startPool();
      expect(await pool.transliterate(["Lakeview"], EN_TO_RU)).toEqual(["Лейквью"]);
      await pool.close();
      await pool.close();
      expect(await rejection(pool.transliterate(["Lakeview"], EN_TO_RU))).toBeInstanceOf(
        TransliteratorUnavailableError,
      );
    },
    TEST_TIMEOUT_MS,
  );
});

describe("the pool behind the engine", () => {
  it(
    "never has more than one write in flight",
    async () => {
      const pool = startPool({ concurrency: 4 });
      let inFlight = 0;
      let maxInFlight = 0;
      let writes = 0;
      let jobsInFlight = 0;
      let maxJobsInFlight = 0;
      const engine = createTransliterationEngine({
        transliterate: async (texts, options) => {
          jobsInFlight++;
          maxJobsInFlight = Math.max(maxJobsInFlight, jobsInFlight);
          try {
            return await pool.transliterate(texts, options);
          } finally {
            jobsInFlight--;
          }
        },
        write: async batch => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await delay(10);
          inFlight--;
          writes++;
          return keyCounts(batch);
        },
        warn: () => undefined,
      });
      const names = ["Lakeview", "Springfield", "Riverside", "Oakwood"];
      const targets: Language[] = ["ru", "ka", "uk", "el", "hy", "bg"];
      const flushes: Promise<unknown>[] = [];
      for (const [index, name] of names.entries()) {
        engine.addFeature(plan(targets.map(to => fill(index + 1, "en", to, name))));
        if (index % 2 === 1) flushes.push(engine.flush());
      }
      await Promise.all(flushes);
      expect(writes).toBe(names.length / 2);
      expect(maxJobsInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBe(1);
      expect(engine.getTotals()).toEqual(Object.fromEntries(targets.map(to => [to, names.length])));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "saves no checkpoint while a worker job or the write of its results is outstanding",
    async () => {
      const pool = startPool();
      let outstandingJobs = 0;
      let outstandingWrites = 0;
      let checkpoints = 0;
      const returned = new Set<string>();
      const written = new Set<string>();
      const filled = new Set<string>();
      const transliterate: Transliterate = async (texts, options) => {
        outstandingJobs++;
        try {
          const results = await pool.transliterate(texts, options);
          for (const result of results) returned.add(`${options.to}:${result}`);
          return results;
        } finally {
          outstandingJobs--;
        }
      };
      const names = ["Lakeview", "Springfield", "Riverside", "Oakwood", "Brookfield", "Fairview"];
      const rows: FeatureRow[] = names.map((name, index) => ({
        osmType: "N",
        osmId: index + 1,
        tags: { place: "village", name, ...(index % 2 === 0 ? {} : { "name:ka": "სოფელი" }) },
        lat: null,
        lon: null,
      }));
      const fillsUpTo = (lastId: number): string[] =>
        rows
          .filter(row => row.osmId <= lastId)
          .flatMap(row =>
            ["ka", "ru", "uk"]
              .filter(language => row.tags[`name:${language}`] === undefined)
              .map(language => `${language}:N${row.osmId}`),
          );
      const checkSettled = (lastId: number) => {
        expect(outstandingJobs).toBe(0);
        expect(outstandingWrites).toBe(0);
        expect([...returned].filter(value => !written.has(value))).toEqual([]);
        expect(fillsUpTo(lastId).filter(target => !filled.has(target))).toEqual([]);
      };
      const postgres: RunDeps["postgres"] = {
        readFeatures: async function* () {
          yield* rows;
        } as PostgresAdapter["readFeatures"],
        countFeatures: async () => rows.length,
        write: async batch => {
          outstandingWrites++;
          await delay(15);
          for (const entry of batch.entries) {
            for (const [key, value] of Object.entries(entry.tags)) {
              const language = key.slice("name:".length).replace(/:x-translit$/, "");
              written.add(`${language}:${value}`);
              filled.add(`${language}:${entry.osmType}${entry.osmId}`);
            }
          }
          outstandingWrites--;
          return keyCounts(batch);
        },
        createCheckpointTable: async () => undefined,
        readCheckpoint: async () => undefined,
        saveCheckpoint: async position => {
          checkpoints++;
          checkSettled(position.osmId);
        },
        deleteCheckpoint: async () => checkSettled(rows.length),
        readImportInfo: async () => ({
          featuresTable: 1,
          hasOsm2pgsqlProperties: true,
          dataDate: SETUP_DATA_DATE,
        }),
        findDefaultLanguageBoundary: async () => undefined,
        lockRun: async () => ({
          acquired: true,
          holdFeatures: async () => undefined,
          confirm: async () => undefined,
          release: async () => undefined,
        }),
      };
      const summary = await run(
        {
          includePoi: false,
          targetLangs: ["ka", "ru", "uk"],
          batchSize: 2,
          concurrency: 2,
        },
        {
          nominatim: {
            locate: async () => ({ location: { chain: [] }, ignoredEntries: [] }),
            readDataDate: async () => NOMINATIM_SETUP_DATA_DATE,
            findDefaultLanguages: async () => new Map(),
          },
          postgres,
          installedPackages: [],
          getTransliterate: () => transliterate,
          warn: () => undefined,
        },
      );
      expect(checkpoints).toBe(names.length / 2);
      expect(returned.size).toBeGreaterThan(0);
      expect(summary.totals).toEqual({
        ka: names.length / 2,
        ru: names.length,
        uk: names.length,
      });
    },
    TEST_TIMEOUT_MS,
  );
});

describe("a text the library fails for, inside a worker", () => {
  it(
    "rejects that call with an ordinary error and keeps the pool working",
    async () => {
      const pool = startPool({ workerPath: THROWING_WORKER });
      const error = await rejection(pool.transliterate(["Lakeview", FAILING_TEXT], EN_TO_RU));
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(TransliteratorUnavailableError);
      expect(error.message).toBe(`injected failure for ${FAILING_TEXT}`);
      const later = await Promise.all([
        pool.transliterate(["Lakeview"], EN_TO_RU),
        pool.transliterate(["Oakwood"], EN_TO_RU),
        pool.transliterate(["Riverside"], EN_TO_RU),
      ]);
      expect(later).toEqual([["Лейквью"], ["Оквуд"], ["Риверсайд"]]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "is skipped and reported by the engine, and the batch's other texts are written",
    async () => {
      const pool = startPool({ workerPath: THROWING_WORKER });
      const { batches, write } = recordingWrite();
      const warnings: string[] = [];
      const engine = createTransliterationEngine({
        transliterate: pool.transliterate,
        write,
        warn: line => warnings.push(line),
      });
      engine.addFeature(plan([fill(1, "en", "ru", "Lakeview")]));
      engine.addFeature(plan([fill(2, "en", "ru", FAILING_TEXT)]));
      engine.addFeature(plan([fill(3, "en", "ru", "Oakwood")]));
      await engine.flush();
      expect(batches).toEqual([
        {
          entries: [
            { osmType: "N", osmId: 1, tags: { "name:ru:x-translit": "Лейквью" } },
            { osmType: "N", osmId: 3, tags: { "name:ru:x-translit": "Оквуд" } },
          ],
        },
      ]);
      expect(engine.getSkipCounts()).toMatchObject({
        transliterationError: 1,
        transliterationErrorsByPair: { "en->ru": 1 },
      });
      const skipped = warnings.filter(line => line.includes("skipped"));
      expect(skipped).toHaveLength(1);
      expect(skipped[0]).toContain("N2");
      expect(skipped[0]).toContain(FAILING_TEXT);
      expect(skipped[0]).toContain(`injected failure for ${FAILING_TEXT}`);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("a failed worker", () => {
  it(
    "rejects its call and every later call with a TransliteratorUnavailableError giving the exit code",
    async () => {
      const pool = startPool({ workerPath: EXITING_WORKER });
      expect(await pool.transliterate(["Lakeview"], EN_TO_RU)).toEqual(["Лейквью"]);
      const error = await rejection(pool.transliterate([EXIT_TEXT], EN_TO_RU));
      expect(error).toBeInstanceOf(TransliteratorUnavailableError);
      expect(error.message).toBe("A transliteration worker failed: it exited with code 3");
      for (const text of ["Lakeview", "Oakwood"]) {
        const later = await rejection(pool.transliterate([text], EN_TO_RU));
        expect(later).toBeInstanceOf(TransliteratorUnavailableError);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "rejects the calls still waiting in the queue when the worker fails",
    async () => {
      const pool = startPool({ workerPath: EXITING_WORKER, concurrency: 1 });
      const outcomes = await Promise.allSettled([
        pool.transliterate([EXIT_TEXT], EN_TO_RU),
        pool.transliterate(["Lakeview"], EN_TO_RU),
        pool.transliterate(["Oakwood"], EN_TO_RU),
      ]);
      for (const outcome of outcomes) {
        expect(outcome.status).toBe("rejected");
        const reason = (outcome as PromiseRejectedResult).reason;
        expect(reason).toBeInstanceOf(TransliteratorUnavailableError);
        expect(reason.message).toBe("A transliteration worker failed: it exited with code 3");
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "rejects the first call with Node's module-not-found error when the worker file is missing",
    async () => {
      const pool = startPool({ workerPath: MISSING_WORKER });
      const error = await rejection(pool.transliterate(["Lakeview"], EN_TO_RU));
      expect(error).toBeInstanceOf(TransliteratorUnavailableError);
      expect(error.message).toMatch(/^A transliteration worker failed: Cannot find module /);
      expect(error.message).toContain("no-such-worker.mjs");
      expect((error.cause as { code?: string }).code).toBe("MODULE_NOT_FOUND");
      const later = await rejection(pool.transliterate(["Oakwood"], EN_TO_RU));
      expect(later).toBeInstanceOf(TransliteratorUnavailableError);
      expect(later.message).toContain("Cannot find module");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "makes the engine's flush reject with that error, without retrying any text alone",
    async () => {
      const pool = startPool({ workerPath: EXITING_WORKER });
      const { calls, transliterate } = recording(pool.transliterate);
      const { batches, write } = recordingWrite();
      const warnings: string[] = [];
      const engine = createTransliterationEngine({
        transliterate,
        write,
        warn: line => warnings.push(line),
      });
      engine.addFeature(plan([fill(1, "en", "ru", "Lakeview")]));
      engine.addFeature(plan([fill(2, "en", "ru", EXIT_TEXT)]));
      engine.addFeature(plan([fill(3, "en", "ru", "Oakwood")]));
      const error = await rejection(engine.flush());
      expect(error).toBeInstanceOf(TransliteratorUnavailableError);
      expect(error.message).toMatch(/code 3/);
      expect(calls).toEqual([{ texts: ["Lakeview", EXIT_TEXT, "Oakwood"], options: EN_TO_RU }]);
      expect(batches).toEqual([]);
      expect(warnings).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "makes the engine's flush reject when the worker file is missing",
    async () => {
      const pool = startPool({ workerPath: MISSING_WORKER });
      const { calls, transliterate } = recording(pool.transliterate);
      const { batches, write } = recordingWrite();
      const engine = createTransliterationEngine({
        transliterate,
        write,
        warn: () => undefined,
      });
      engine.addFeature(plan([fill(1, "en", "ru", "Lakeview"), fill(1, "en", "ka", "Lakeview")]));
      engine.addFeature(plan([fill(2, "en", "ru", "Oakwood"), fill(2, "en", "ka", "Oakwood")]));
      const error = await rejection(engine.flush());
      expect(error).toBeInstanceOf(TransliteratorUnavailableError);
      expect(error.message).toContain("Cannot find module");
      expect(calls).toEqual([
        { texts: ["Lakeview", "Oakwood"], options: EN_TO_RU },
        {
          texts: ["Lakeview", "Oakwood"],
          options: { from: "en", to: "ka", spelling: "established" },
        },
      ]);
      expect(batches).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});
