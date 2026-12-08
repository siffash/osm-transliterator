import { transliterate as libraryTransliterate, validateLanguage } from "transliterate-any-to-any";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { FIXTURE_NAMES, loadFixture } from "../../test/fixtures";
import { findChainDefaultLanguage } from "./boundary-index";
import { analyzeGaps, type DirectWrite, type Fill, type OsmType } from "./gap-analyzer";
import { resolveSourceLanguage } from "./language-resolver";
import {
  type BucketTarget,
  createTransliterationEngine,
  type FeaturePlan,
  type Transliterate,
  type TransliterateOptions,
  TransliteratorUnavailableError,
  type WriteBatch,
} from "./transliteration-engine";

vi.mock("transliterate-any-to-any", async importOriginal => {
  const actual = await importOriginal<typeof import("transliterate-any-to-any")>();
  return { ...actual, validateLanguage: vi.fn(actual.validateLanguage) };
});

const validateSpy = vi.mocked(validateLanguage);

const HR_NAMES = [
  "Zagreb",
  "Split",
  "Rijeka",
  "Osijek",
  "Zadar",
  "Pula",
  "Karlovac",
  "Sisak",
  "Varaždin",
  "Šibenik",
  "Vinkovci",
  "Vukovar",
  "Dubrovnik",
  "Koprivnica",
  "Gračac",
];

type Call = { texts: string[]; options: TransliterateOptions };

const fill = (
  osmId: number,
  fromLanguage: string,
  toLanguage: string,
  text: string,
  key = toLanguage === "sr" ? "name:sr-Latn:x-translit" : `name:${toLanguage}:x-translit`,
  osmType: OsmType = "N",
): Fill => ({ osmType, osmId, fromLanguage, toLanguage, text, key });

const direct = (
  osmId: number,
  key: string,
  value: string,
  countsFor: string,
  osmType: OsmType = "N",
): DirectWrite => ({ osmType, osmId, key, value, countsFor });

const plan = (fills: Fill[] = [], directWrites: DirectWrite[] = []): FeaturePlan => ({
  fills,
  directWrites,
  noPrimarySource: false,
});

const hrMixedWrites = (osmId: number): DirectWrite[] => [
  direct(osmId, "name:hr:x-translit", "Gračac", "hr"),
  direct(osmId, "name:sr-Latn:x-translit", "Gračac", "sr"),
];

const tag = (text: string, { to }: TransliterateOptions) => `${text}@${to}`;

const tagAll: Transliterate = async (texts, options) => texts.map(text => tag(text, options));

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type SetupOptions = {
  batchSize?: number;
  transliterate?: Transliterate;
  rows?: (batch: WriteBatch) => number;
  writeDelay?: number;
  failWrite?: (batch: WriteBatch) => boolean;
};

const setup = ({
  batchSize = 100,
  transliterate = tagAll,
  rows = batch => batch.entries.length,
  writeDelay = 0,
  failWrite = () => false,
}: SetupOptions = {}) => {
  const calls: Call[] = [];
  const events: string[] = [];
  const writes: WriteBatch[] = [];
  const completed: WriteBatch[] = [];
  const warnings: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fakeTransliterate = vi.fn<Transliterate>(async (texts, options) => {
    calls.push({ texts: [...texts], options: { ...options } });
    events.push(`start ${texts.join("|")}`);
    try {
      return await transliterate(texts, options);
    } finally {
      events.push(`end ${texts.join("|")}`);
    }
  });
  const write = vi.fn(async (batch: WriteBatch) => {
    writes.push(batch);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (writeDelay > 0) await delay(writeDelay);
      if (failWrite(batch)) throw new Error(`${batch.key}: write failed`);
      completed.push(batch);
      return rows(batch);
    } finally {
      inFlight--;
    }
  });
  const engine = createTransliterationEngine({
    batchSize,
    transliterate: fakeTransliterate,
    write,
    warn: line => warnings.push(line),
  });
  return {
    engine,
    calls,
    events,
    writes,
    completed,
    warnings,
    transliterate: fakeTransliterate,
    write,
    maxInFlight: () => maxInFlight,
  };
};

const keysOf = (writes: WriteBatch[]) => writes.map(({ key }) => key);

const idsOf = (batch: WriteBatch) => batch.entries.map(entry => entry.osmId);

const pairLines = (warnings: string[], pair: string) => warnings.filter(l => l.includes(pair));

describe("createTransliterationEngine", () => {
  it("rejects a batch size that is not a positive integer", () => {
    for (const batchSize of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        createTransliterationEngine({
          batchSize,
          transliterate: tagAll,
          write: async () => 0,
          warn: () => undefined,
        }),
      ).toThrow(RangeError);
    }
  });

  it("accepts the library's own transliterate and writes its results", async () => {
    const writes: WriteBatch[] = [];
    const engine = createTransliterationEngine({
      batchSize: 10,
      transliterate: libraryTransliterate,
      write: async batch => {
        writes.push(batch);
        return batch.entries.length;
      },
      warn: () => undefined,
    });
    await engine.addFeature(plan([fill(1, "ru", "pl", "Москва")]));
    await engine.flushAll();
    expect(writes).toHaveLength(1);
    expect(writes[0].key).toBe("name:pl:x-translit");
    expect(writes[0].entries[0].value).not.toBe("Москва");
    expect(engine.getTotals()).toEqual({ pl: 1 });
  });

  it("ignores noPrimarySource", async () => {
    const t = setup();
    await t.engine.addFeature({ fills: [], directWrites: [], noPrimarySource: true });
    await t.engine.flushAll();
    expect(t.transliterate).not.toHaveBeenCalled();
    expect(t.write).not.toHaveBeenCalled();
    await t.engine.addFeature({
      fills: [fill(1, "hr", "ru", "Zagreb")],
      directWrites: [direct(1, "name:hr:x-translit", "Zagreb", "hr")],
      noPrimarySource: true,
    });
    await t.engine.flushAll();
    expect(keysOf(t.writes)).toEqual(["name:ru:x-translit", "name:hr:x-translit"]);
  });
});

describe("buckets", () => {
  it("groups entries by (from, to)", async () => {
    const t = setup();
    await t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")]));
    await t.engine.addFeature(plan([fill(2, "hr", "ru", "Split"), fill(2, "pl", "ru", "Kraków")]));
    await t.engine.addFeature(plan([fill(3, "hr", "de", "Rijeka")]));
    expect(t.transliterate).not.toHaveBeenCalled();
    await t.engine.flushAll();
    expect(t.calls).toEqual([
      { texts: ["Zagreb", "Split"], options: { from: "hr", to: "ru", spelling: "established" } },
      { texts: ["Zagreb", "Rijeka"], options: { from: "hr", to: "de", spelling: "established" } },
      { texts: ["Kraków"], options: { from: "pl", to: "ru", spelling: "established" } },
    ]);
    expect(t.writes.map(batch => [batch.key, idsOf(batch)])).toEqual([
      ["name:ru:x-translit", [1, 2]],
      ["name:de:x-translit", [1, 3]],
      ["name:ru:x-translit", [2]],
    ]);
    await t.engine.flushAll();
    expect(t.transliterate).toHaveBeenCalledTimes(3);
  });

  it("flushes a bucket by itself the instant it reaches the batch size", async () => {
    const t = setup({ batchSize: 2 });
    await t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")]));
    expect(t.transliterate).not.toHaveBeenCalled();
    expect(t.write).not.toHaveBeenCalled();
    await t.engine.addFeature(plan([fill(2, "hr", "ru", "Split")]));
    expect(t.calls).toEqual([
      { texts: ["Zagreb", "Split"], options: { from: "hr", to: "ru", spelling: "established" } },
    ]);
    expect(t.writes).toEqual([
      {
        key: "name:ru:x-translit",
        entries: [
          { osmType: "N", osmId: 1, value: "Zagreb@ru" },
          { osmType: "N", osmId: 2, value: "Split@ru" },
        ],
      },
    ]);
    await t.engine.flushAll();
    expect(t.calls.map(call => [call.options.from, call.options.to, call.texts])).toEqual([
      ["hr", "ru", ["Zagreb", "Split"]],
      ["hr", "de", ["Zagreb"]],
    ]);
  });

  it("flushes a bucket that fills on the N-th feature once, not again on flush-everything", async () => {
    const t = setup({ batchSize: 3 });
    await t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb")]));
    await t.engine.addFeature(plan([fill(2, "hr", "ru", "Split")]));
    expect(t.transliterate).not.toHaveBeenCalled();
    await t.engine.addFeature(plan([fill(3, "hr", "ru", "Rijeka")]));
    expect(t.transliterate).toHaveBeenCalledTimes(1);
    expect(t.write).toHaveBeenCalledTimes(1);
    await t.engine.flushAll();
    expect(t.transliterate).toHaveBeenCalledTimes(1);
    expect(t.write).toHaveBeenCalledTimes(1);
    expect(t.engine.getTotals()).toEqual({ ru: 3 });
  });

  it("flush-everything drains every bucket and the direct-write queue and waits for the last write", async () => {
    const t = setup({ writeDelay: 15 });
    await t.engine.addFeature(
      plan(
        [fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")],
        [direct(1, "name:hr:x-translit", "Zagreb", "hr")],
      ),
    );
    await t.engine.addFeature(
      plan([fill(2, "pl", "ru", "Kraków")], [direct(2, "name:sr-Latn:x-translit", "Kraków", "sr")]),
    );
    await t.engine.flushAll();
    expect(keysOf(t.writes)).toEqual([
      "name:ru:x-translit",
      "name:de:x-translit",
      "name:ru:x-translit",
      "name:hr:x-translit",
      "name:sr-Latn:x-translit",
    ]);
    expect(t.completed).toHaveLength(5);
    await t.engine.flushAll();
    expect(t.transliterate).toHaveBeenCalledTimes(3);
    expect(t.write).toHaveBeenCalledTimes(5);
  });

  it("calls transliterate once per bucket for the whole batch and pairs results with targets by index", async () => {
    const t = setup({
      transliterate: async texts => texts.map((text, index) => `${index}:${text.toUpperCase()}`),
    });
    for (const [index, name] of HR_NAMES.slice(0, 5).entries()) {
      await t.engine.addFeature(plan([fill(10 + index, "hr", "ru", name)]));
    }
    await t.engine.flushAll();
    expect(t.calls).toEqual([
      {
        texts: HR_NAMES.slice(0, 5),
        options: { from: "hr", to: "ru", spelling: "established" },
      },
    ]);
    expect(t.writes).toHaveLength(1);
    expect(t.writes[0].entries).toEqual(
      HR_NAMES.slice(0, 5).map((name, index) => ({
        osmType: "N",
        osmId: 10 + index,
        value: `${index}:${name.toUpperCase()}`,
      })),
    );
  });

  it("normalizes each fill's text before validating and queueing it", async () => {
    const t = setup();
    await t.engine.addFeature(plan([fill(1, "hr", "ru", "  Grac\u030Cac  ")]));
    await t.engine.flushAll();
    expect(t.calls[0].texts).toEqual(["Gračac"]);
  });

  it("stores bucket targets as { osmType, osmId } only, and writes entries without a language", async () => {
    expectTypeOf<BucketTarget>().toEqualTypeOf<{ osmType: OsmType; osmId: number }>();
    const t = setup();
    await t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb", "name:ru:x-translit", "W")]));
    await t.engine.flushAll();
    expect(t.writes[0].entries).toEqual([{ osmType: "W", osmId: 1, value: "Zagreb@ru" }]);
    expect(Object.keys(t.writes[0].entries[0]).sort()).toEqual(["osmId", "osmType", "value"]);
  });

  it("puts two targets of one feature in different scripts into different buckets, each with its own source", async () => {
    const t = setup();
    await t.engine.addFeature(
      plan([fill(1, "en", "de", "Lakeview"), fill(1, "ru", "bg", "Москва")]),
    );
    await t.engine.flushAll();
    expect(t.calls.map(({ texts, options }) => [texts, options.from, options.to])).toEqual([
      [["Lakeview"], "en", "de"],
      [["Москва"], "ru", "bg"],
    ]);
  });

  it("puts a step-4 sr fill into the ordinary (from, 'sr') bucket", async () => {
    const t = setup();
    await t.engine.addFeature(plan([fill(1, "hr", "sr", "Zagreb", "name:sr-Latn:x-translit")]));
    await t.engine.addFeature(plan([fill(2, "hr", "sr", "Split", "name:sr-Latn:x-translit")]));
    await t.engine.flushAll();
    expect(t.calls).toEqual([
      { texts: ["Zagreb", "Split"], options: { from: "hr", to: "sr", spelling: "established" } },
    ]);
    expect(t.writes).toEqual([
      {
        key: "name:sr-Latn:x-translit",
        entries: [
          { osmType: "N", osmId: 1, value: "Zagreb@sr" },
          { osmType: "N", osmId: 2, value: "Split@sr" },
        ],
      },
    ]);
    expect(t.engine.getTotals()).toEqual({ sr: 2 });
  });
});

describe("validation at hand-in", () => {
  it("never queues a fill whose text fails validateLanguage, and checks it once per (feature, target)", async () => {
    const t = setup();
    validateSpy.mockClear();
    await t.engine.addFeature(
      plan([
        fill(1, "ru", "de", "Zagreb"),
        fill(1, "ru", "fr", "Zagreb"),
        fill(1, "hr", "de", "Zagreb"),
      ]),
    );
    expect(validateSpy).toHaveBeenCalledTimes(3);
    expect(validateSpy.mock.calls).toEqual([
      ["ru", "Zagreb"],
      ["ru", "Zagreb"],
      ["hr", "Zagreb"],
    ]);
    expect(t.engine.getSkipCounts().validation).toBe(2);
    await t.engine.flushAll();
    expect(validateSpy).toHaveBeenCalledTimes(3);
    expect(t.calls.map(call => [call.options.from, call.options.to])).toEqual([["hr", "de"]]);
    expect(t.engine.getSkipCounts()).toEqual({
      validation: 2,
      emptyResult: 0,
      transliterationError: 0,
      transliterationErrorsByPair: {},
    });
  });

  it("does not check direct writes", async () => {
    const t = setup();
    validateSpy.mockClear();
    await t.engine.addFeature(plan([], [direct(1, "name:en:x-translit", "Москва", "en")]));
    await t.engine.flushAll();
    expect(validateSpy).not.toHaveBeenCalled();
    expect(t.writes).toHaveLength(1);
  });
});

describe("result checks", () => {
  it("drops and counts blank results and writes the bucket's other entries", async () => {
    const t = setup({
      transliterate: async (texts, options) =>
        texts.map(text =>
          text === "Split" ? "" : text === "Rijeka" ? "  \t" : tag(text, options),
        ),
    });
    for (const [index, name] of ["Zagreb", "Split", "Rijeka", "Osijek"].entries()) {
      await t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name)]));
    }
    await t.engine.flushAll();
    expect(t.writes).toEqual([
      {
        key: "name:ru:x-translit",
        entries: [
          { osmType: "N", osmId: 1, value: "Zagreb@ru" },
          { osmType: "N", osmId: 4, value: "Osijek@ru" },
        ],
      },
    ]);
    expect(t.engine.getSkipCounts()).toMatchObject({ emptyResult: 2, transliterationError: 0 });
    expect(t.warnings).toEqual([]);
  });

  it.each([
    ["an undefined", undefined],
    ["a null", null],
  ] as const)(
    "drops and counts %s result in a batch reply as an empty result",
    async (_, blank) => {
      const t = setup({
        transliterate: async (texts, options) =>
          texts.map(text => (text === "Split" ? blank : tag(text, options))) as string[],
      });
      for (const [index, name] of ["Zagreb", "Split", "Rijeka"].entries()) {
        await t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name)]));
      }
      await t.engine.flushAll();
      expect(idsOf(t.writes[0])).toEqual([1, 3]);
      expect(t.engine.getSkipCounts()).toMatchObject({ emptyResult: 1, transliterationError: 0 });
      expect(t.warnings).toEqual([]);
    },
  );

  it("makes no write for a bucket whose results are all blank", async () => {
    const t = setup({
      transliterate: async (texts, options) =>
        texts.map(text => (options.to === "ru" ? " " : tag(text, options))),
    });
    await t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")]));
    await t.engine.addFeature(plan([fill(2, "hr", "ru", "Split")]));
    await t.engine.flushAll();
    expect(keysOf(t.writes)).toEqual(["name:de:x-translit"]);
    expect(t.engine.getSkipCounts().emptyResult).toBe(2);
    expect(t.engine.getTotals()).toEqual({ de: 1 });
  });

  const batchFailures: [string, Transliterate, string][] = [
    [
      "throws",
      async () => {
        throw new Error("batch exploded");
      },
      "batch exploded",
    ],
    [
      "returns fewer results",
      async texts => texts.slice(1).map(() => "BAD"),
      "returned 2 results for 3 texts",
    ],
    [
      "returns more results",
      async texts => [...texts, "x"].map(() => "BAD"),
      "returned 4 results for 3 texts",
    ],
    [
      "returns no list",
      async texts => texts.join("|") as unknown as string[],
      "returned no list of results for 3 texts",
    ],
  ];

  it.each(batchFailures)(
    "retries a batch that %s one text at a time, in order, one call at a time",
    async (_mode, failBatch, failure) => {
      const t = setup({
        transliterate: async (texts, options) => {
          await delay(2);
          return texts.length > 1 ? failBatch(texts, options) : [`one:${texts[0]}`];
        },
      });
      for (const [index, name] of ["Zagreb", "Split", "Rijeka"].entries()) {
        await t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name)]));
      }
      await expect(t.engine.flushAll()).resolves.toBeUndefined();
      expect(t.calls.map(call => call.texts)).toEqual([
        ["Zagreb", "Split", "Rijeka"],
        ["Zagreb"],
        ["Split"],
        ["Rijeka"],
      ]);
      expect(t.calls.every(call => call.options.spelling === "established")).toBe(true);
      expect(t.events.slice(2)).toEqual([
        "start Zagreb",
        "end Zagreb",
        "start Split",
        "end Split",
        "start Rijeka",
        "end Rijeka",
      ]);
      expect(t.writes).toEqual([
        {
          key: "name:ru:x-translit",
          entries: [
            { osmType: "N", osmId: 1, value: "one:Zagreb" },
            { osmType: "N", osmId: 2, value: "one:Split" },
            { osmType: "N", osmId: 3, value: "one:Rijeka" },
          ],
        },
      ]);
      expect(t.engine.getSkipCounts()).toMatchObject({ emptyResult: 0, transliterationError: 0 });
      expect(t.warnings).toHaveLength(1);
      expect(t.warnings[0]).toContain("hr->ru");
      expect(t.warnings[0]).toContain("3 texts");
      expect(t.warnings[0]).toContain(failure);
    },
  );

  const singleFailures: [string, (text: string) => string[], string][] = [
    [
      "throws",
      text => {
        throw new Error(`cannot handle ${text}`);
      },
      "cannot handle Rijeka",
    ],
    ["returns no result", () => [], "returned 0 results for 1 text"],
    ["returns two results", text => [text, text], "returned 2 results for 1 text"],
    [
      "returns no list",
      text => text as unknown as string[],
      "returned no list of results for 1 text",
    ],
  ];

  it.each(singleFailures)(
    "skips a text whose own call %s, after retrying every text of the batch",
    async (_mode, failOne, failure) => {
      const t = setup({
        transliterate: async (texts, options) => {
          if (texts.includes("Rijeka")) {
            if (texts.length > 1) throw new Error("batch with Rijeka failed");
            return failOne("Rijeka");
          }
          return texts.map(text => tag(text, options));
        },
      });
      const names = ["Zagreb", "Split", "Rijeka", "Osijek", "Zadar"];
      for (const [index, name] of names.entries()) {
        await t.engine.addFeature(
          plan([fill(index + 1, "hr", "ru", name, "name:ru:x-translit", "W")]),
        );
      }
      await expect(t.engine.flushAll()).resolves.toBeUndefined();
      expect(t.calls.map(call => call.texts)).toEqual([names, ...names.map(name => [name])]);
      expect(t.writes).toHaveLength(1);
      expect(idsOf(t.writes[0])).toEqual([1, 2, 4, 5]);
      expect(t.engine.getSkipCounts()).toEqual({
        validation: 0,
        emptyResult: 0,
        transliterationError: 1,
        transliterationErrorsByPair: { "hr->ru": 1 },
      });
      expect(t.warnings).toHaveLength(2);
      expect(t.warnings[0]).toContain("hr->ru");
      expect(t.warnings[0]).toContain("5 texts");
      expect(t.warnings[0]).toContain("batch with Rijeka failed");
      expect(t.warnings[1]).toContain("hr->ru");
      expect(t.warnings[1]).toContain("W3");
      expect(t.warnings[1]).toContain("Rijeka");
      expect(t.warnings[1]).toContain(failure);
    },
  );

  it("reports a long skipped text by its first 200 characters", async () => {
    const long = Array.from({ length: 40 }, (_, index) => HR_NAMES[index % HR_NAMES.length]).join(
      " ",
    );
    expect(long.length).toBeGreaterThan(200);
    const t = setup({
      transliterate: async (texts, options) => {
        if (texts.includes(long)) throw new Error("too long");
        return texts.map(text => tag(text, options));
      },
    });
    await t.engine.addFeature(plan([fill(7, "hr", "ru", long)]));
    await t.engine.flushAll();
    expect(t.warnings).toHaveLength(2);
    expect(t.warnings[1]).toContain(`"${long.slice(0, 200)}"`);
    expect(t.warnings[1]).not.toContain(long.slice(0, 201));
    expect(t.warnings[1]).toContain("too long");
  });

  it.each([
    ["a whitespace-only", "   "],
    ["an undefined", undefined],
    ["a null", null],
  ] as const)(
    "counts %s single-text result as an empty result, not a transliteration error",
    async (_, blank) => {
      const t = setup({
        transliterate: async (texts, options) => {
          if (texts.length > 1) throw new Error("batch failed");
          return (texts[0] === "Split" ? [blank] : [tag(texts[0], options)]) as string[];
        },
      });
      for (const [index, name] of ["Zagreb", "Split", "Rijeka"].entries()) {
        await t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name)]));
      }
      await t.engine.flushAll();
      expect(idsOf(t.writes[0])).toEqual([1, 3]);
      expect(t.engine.getSkipCounts()).toMatchObject({ emptyResult: 1, transliterationError: 0 });
      expect(t.warnings).toHaveLength(1);
    },
  );

  it("skips every text of a pair that always fails, and caps its reports at 10 lines plus a last one", async () => {
    const t = setup({
      transliterate: async (texts, options) => {
        if (options.to === "ru") throw new Error(`no ${options.from} to ru`);
        return texts.map(text => tag(text, options));
      },
    });
    const twelve = HR_NAMES.slice(0, 12);
    for (const [index, name] of twelve.entries()) {
      await t.engine.addFeature(
        plan([fill(index + 1, "hr", "ru", name), fill(index + 1, "hr", "de", name)]),
      );
    }
    await expect(t.engine.flushAll()).resolves.toBeUndefined();
    expect(keysOf(t.writes)).toEqual(["name:de:x-translit"]);
    expect(t.writes[0].entries).toHaveLength(12);
    expect(t.engine.getSkipCounts()).toMatchObject({
      transliterationError: 12,
      transliterationErrorsByPair: { "hr->ru": 12 },
    });
    const lines = pairLines(t.warnings, "hr->ru");
    expect(t.warnings).toEqual(lines);
    expect(lines).toHaveLength(11);
    expect(lines[0]).toContain("12 texts");
    for (const [index, name] of twelve.slice(0, 9).entries()) {
      expect(lines[index + 1]).toContain(`N${index + 1}`);
      expect(lines[index + 1]).toContain(name);
    }
    expect(lines[10]).toContain("only counted");
    expect(lines[10]).not.toContain(twelve[9]);

    await t.engine.addFeature(plan([fill(13, "hr", "ru", "Vukovar")]));
    await t.engine.addFeature(plan([fill(14, "hr", "ru", "Dubrovnik")]));
    await t.engine.addFeature(plan([fill(15, "pl", "ru", "Kraków")]));
    await t.engine.flushAll();
    expect(t.engine.getSkipCounts()).toMatchObject({
      transliterationError: 15,
      transliterationErrorsByPair: { "hr->ru": 14, "pl->ru": 1 },
    });
    expect(pairLines(t.warnings, "hr->ru")).toHaveLength(11);
    const other = pairLines(t.warnings, "pl->ru");
    expect(other).toHaveLength(2);
    expect(other[1]).toContain("Kraków");
    expect(t.warnings).toHaveLength(13);
  });
});

describe("TransliteratorUnavailableError", () => {
  it("is never retried or skipped when the batch call rejects with it", async () => {
    const unavailable = new TransliteratorUnavailableError("worker exited with code 1");
    const t = setup({
      transliterate: async (texts, options) => {
        if (options.to === "ru") throw unavailable;
        return texts.map(text => tag(text, options));
      },
    });
    await t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb")]));
    await t.engine.addFeature(plan([fill(2, "hr", "ru", "Split")]));
    await expect(t.engine.flushAll()).rejects.toBe(unavailable);
    expect(t.calls.filter(call => call.options.to === "ru")).toHaveLength(1);
    expect(t.writes.filter(batch => batch.key === "name:ru:x-translit")).toEqual([]);
    expect(t.engine.getSkipCounts()).toEqual({
      validation: 0,
      emptyResult: 0,
      transliterationError: 0,
      transliterationErrorsByPair: {},
    });
    expect(t.warnings).toEqual([]);
  });

  it("stops the retry as soon as a single-text call rejects with it", async () => {
    const unavailable = new TransliteratorUnavailableError("worker crashed");
    const t = setup({
      transliterate: async texts => {
        if (texts.length > 1) throw new Error("batch failed");
        throw unavailable;
      },
    });
    for (const [index, name] of ["Zagreb", "Split", "Rijeka"].entries()) {
      await t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name)]));
    }
    await expect(t.engine.flushAll()).rejects.toBe(unavailable);
    expect(t.calls.map(call => call.texts)).toEqual([["Zagreb", "Split", "Rijeka"], ["Zagreb"]]);
    expect(t.write).not.toHaveBeenCalled();
    expect(t.engine.getSkipCounts().transliterationError).toBe(0);
    expect(t.warnings).toHaveLength(1);
  });
});

describe("direct-write queue", () => {
  it("flushes Serbian values and copy-backs at the batch size without transliterating", async () => {
    const t = setup({ batchSize: 4 });
    await t.engine.addFeature(plan([], hrMixedWrites(1)));
    await t.engine.addFeature(plan([], [direct(2, "name:hr:x-translit", "Zagreb", "hr")]));
    expect(t.write).not.toHaveBeenCalled();
    await t.engine.addFeature(plan([], [direct(3, "name:en:x-translit", "Lakeview", "en")]));
    expect(keysOf(t.writes)).toEqual([
      "name:hr:x-translit",
      "name:sr-Latn:x-translit",
      "name:en:x-translit",
    ]);
    expect(t.writes.map(batch => batch.entries)).toEqual([
      [
        { osmType: "N", osmId: 1, value: "Gračac" },
        { osmType: "N", osmId: 2, value: "Zagreb" },
      ],
      [{ osmType: "N", osmId: 1, value: "Gračac" }],
      [{ osmType: "N", osmId: 3, value: "Lakeview" }],
    ]);
    expect(t.transliterate).not.toHaveBeenCalled();
    await t.engine.flushAll();
    expect(t.write).toHaveBeenCalledTimes(3);
  });

  it("writes every planned direct write of the fixtures under its own key", async () => {
    let planned = 0;
    for (const name of FIXTURE_NAMES) {
      const { feature, location } = loadFixture(name);
      const region = findChainDefaultLanguage(location.chain);
      const source = resolveSourceLanguage(feature, region, location.countryCode);
      const { directWrites } = analyzeGaps(feature, source, region, {});
      planned += directWrites.length;
      const t = setup();
      await t.engine.addFeature(plan([], directWrites));
      await t.engine.flushAll();
      expect(keysOf(t.writes)).toEqual([...new Set(directWrites.map(entry => entry.key))]);
      for (const entry of directWrites) {
        expect(entry.key).toMatch(/^name:[a-z]+(-Latn)?:x-translit$/);
        const batch = t.writes.find(b => b.key === entry.key);
        expect(batch?.entries).toContainEqual({
          osmType: entry.osmType,
          osmId: entry.osmId,
          value: entry.value,
        });
      }
    }
    expect(planned).toBeGreaterThan(0);
  });

  it("writes fixture hr-mixed's two direct writes as two statements, one key each", async () => {
    const t = setup();
    await t.engine.addFeature(plan([], hrMixedWrites(-3)));
    await t.engine.flushAll();
    expect(t.writes).toEqual([
      { key: "name:hr:x-translit", entries: [{ osmType: "N", osmId: -3, value: "Gračac" }] },
      { key: "name:sr-Latn:x-translit", entries: [{ osmType: "N", osmId: -3, value: "Gračac" }] },
    ]);
  });

  it("writes one key as one statement, whichever features it comes from", async () => {
    const t = setup({ rows: () => 5 });
    await t.engine.addFeature(plan([], [direct(1, "name:sr-Latn:x-translit", "Beograd", "sr")]));
    await t.engine.addFeature(plan([], hrMixedWrites(2)));
    await t.engine.flushAll();
    expect(t.writes.map(batch => ({ key: batch.key, ids: idsOf(batch) }))).toEqual([
      { key: "name:sr-Latn:x-translit", ids: [1, 2] },
      { key: "name:hr:x-translit", ids: [2] },
    ]);
    expect(t.engine.getTotals()).toEqual({ sr: 5, hr: 5 });
  });
});

describe("write order", () => {
  it("sends buckets first, then the direct writes in the order their keys first came", async () => {
    const t = setup({
      transliterate: async (texts, options) => {
        await delay(options.to === "ru" ? 20 : 1);
        return texts.map(text => tag(text, options));
      },
    });
    await t.engine.addFeature(
      plan(
        [fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")],
        [
          direct(1, "name:sr-Latn:x-translit", "Zagreb", "sr"),
          direct(1, "name:hr:x-translit", "Zagreb", "hr"),
        ],
      ),
    );
    await t.engine.flushAll();
    expect(keysOf(t.writes)).toEqual([
      "name:ru:x-translit",
      "name:de:x-translit",
      "name:sr-Latn:x-translit",
      "name:hr:x-translit",
    ]);
  });

  it("writes buckets that fill on the same feature in the order they were first filled", async () => {
    const t = setup({ batchSize: 2 });
    await t.engine.addFeature(plan([fill(1, "hr", "de", "Zagreb"), fill(1, "hr", "ru", "Zagreb")]));
    await t.engine.addFeature(plan([fill(2, "hr", "ru", "Split"), fill(2, "hr", "de", "Split")]));
    expect(keysOf(t.writes)).toEqual(["name:de:x-translit", "name:ru:x-translit"]);
  });

  it("starts the transliterate calls of one flush without waiting for each other", async () => {
    const t = setup({
      transliterate: async (texts, options) => {
        await delay(5);
        return texts.map(text => tag(text, options));
      },
    });
    await t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Rijeka")]));
    await t.engine.flushAll();
    expect(t.events).toEqual(["start Zagreb", "start Rijeka", "end Zagreb", "end Rijeka"]);
  });

  it("stops at the first failed write and makes no later one", async () => {
    const t = setup({ failWrite: batch => batch.key === "name:hr:x-translit" });
    await t.engine.addFeature(plan([], hrMixedWrites(1)));
    await expect(t.engine.flushAll()).rejects.toThrow("name:hr:x-translit: write failed");
    expect(keysOf(t.writes)).toEqual(["name:hr:x-translit"]);
    expect(t.completed).toEqual([]);
  });

  it("never splits a feature's direct writes across flushes, even with batch size 1", async () => {
    const t = setup({ batchSize: 1 });
    await t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb")], hrMixedWrites(1)));
    expect(keysOf(t.writes)).toEqual([
      "name:ru:x-translit",
      "name:hr:x-translit",
      "name:sr-Latn:x-translit",
    ]);
    await t.engine.flushAll();
    expect(t.write).toHaveBeenCalledTimes(3);
  });

  it("never has more than one write in flight", async () => {
    const t = setup({
      writeDelay: 5,
      transliterate: async (texts, options) => {
        await delay(options.to === "de" ? 1 : 8);
        return texts.map(text => tag(text, options));
      },
    });
    await t.engine.addFeature(
      plan(
        [
          fill(1, "hr", "ru", "Zagreb"),
          fill(1, "hr", "de", "Zagreb"),
          fill(1, "hr", "fr", "Zagreb"),
        ],
        [direct(1, "name:en:x-translit", "Zagreb", "en"), ...hrMixedWrites(1)],
      ),
    );
    await t.engine.addFeature(
      plan([fill(2, "pl", "ru", "Kraków")], [direct(2, "name:pl:x-translit", "Kraków", "pl")]),
    );
    await t.engine.flushAll();
    expect(t.write).toHaveBeenCalledTimes(8);
    expect(t.maxInFlight()).toBe(1);
  });
});

describe("totals", () => {
  it("credits each statement's row count to its language", async () => {
    const counts: Record<string, number> = {
      "name:ru:x-translit": 3,
      "name:de:x-translit": 8,
      "name:hr:x-translit": 2,
      "name:en:x-translit": 4,
      "name:sr-Latn:x-translit": 5,
    };
    const t = setup({ rows: batch => counts[batch.key] });
    await t.engine.addFeature(
      plan([fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")], hrMixedWrites(1)),
    );
    await t.engine.addFeature(
      plan(
        [],
        [
          direct(2, "name:en:x-translit", "Lakeview", "en"),
          direct(2, "name:sr-Latn:x-translit", "Beograd", "sr"),
        ],
      ),
    );
    await t.engine.flushAll();
    expect(t.engine.getTotals()).toEqual({ ru: 3, de: 8, hr: 2, en: 4, sr: 5 });
  });
});
