import {
  type Language,
  transliterate as libraryTransliterate,
  validateLanguage,
} from "transliterate-any-to-any";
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
  fromLanguage: Language,
  toLanguage: Language,
  text: string,
  key = toLanguage === "sr" ? "name:sr-Latn:x-translit" : `name:${toLanguage}:x-translit`,
  osmType: OsmType = "N",
): Fill => ({ osmType, osmId, fromLanguage, toLanguage, text, key });

const direct = (
  osmId: number,
  key: string,
  value: string,
  countsFor: Language,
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
  transliterate?: Transliterate;
  rows?: (batch: WriteBatch) => Record<string, number>;
  writeDelay?: number;
  failWrite?: (batch: WriteBatch) => boolean;
};

const keyCounts = (batch: WriteBatch): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const entry of batch.entries) {
    for (const key of Object.keys(entry.tags)) counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
};

const setup = ({
  transliterate = tagAll,
  rows = keyCounts,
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
    events.push(`write ${idsOf(batch).join(",")}`);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (writeDelay > 0) await delay(writeDelay);
      if (failWrite(batch)) throw new Error("write failed");
      completed.push(batch);
      return rows(batch);
    } finally {
      inFlight--;
    }
  });
  const engine = createTransliterationEngine({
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

const keysOf = (writes: WriteBatch[]) => [
  ...new Set(writes.flatMap(batch => batch.entries.flatMap(entry => Object.keys(entry.tags)))),
];

const idsOf = (batch: WriteBatch) => batch.entries.map(entry => entry.osmId);

const valuesOf = (batch: WriteBatch, key: string) =>
  batch.entries.filter(entry => key in entry.tags).map(entry => [entry.osmId, entry.tags[key]]);

const pairLines = (warnings: string[], pair: string) => warnings.filter(l => l.includes(pair));

const NO_SKIPS = {
  validation: 0,
  emptyResult: 0,
  transliterationError: 0,
  transliterationErrorsByPair: {},
};

describe("createTransliterationEngine", () => {
  it("accepts the library's own transliterate and writes its results", async () => {
    const writes: WriteBatch[] = [];
    const engine = createTransliterationEngine({
      transliterate: libraryTransliterate,
      write: async batch => {
        writes.push(batch);
        return keyCounts(batch);
      },
      warn: () => undefined,
    });
    engine.addFeature(plan([fill(1, "ru", "pl", "Москва")]));
    await engine.flush();
    expect(writes).toHaveLength(1);
    expect(Object.keys(writes[0].entries[0].tags)).toEqual(["name:pl:x-translit"]);
    expect(writes[0].entries[0].tags["name:pl:x-translit"]).not.toBe("Москва");
    expect(engine.getTotals()).toEqual({ pl: 1 });
  });

  it("ignores noPrimarySource", async () => {
    const t = setup();
    t.engine.addFeature({ fills: [], directWrites: [], noPrimarySource: true });
    await t.engine.flush();
    expect(t.transliterate).not.toHaveBeenCalled();
    expect(t.write).not.toHaveBeenCalled();
    t.engine.addFeature({
      fills: [fill(1, "hr", "ru", "Zagreb")],
      directWrites: [direct(1, "name:hr:x-translit", "Zagreb", "hr")],
      noPrimarySource: true,
    });
    await t.engine.flush();
    expect(keysOf(t.writes)).toEqual(["name:ru:x-translit", "name:hr:x-translit"]);
  });
});

describe("buckets", () => {
  it("groups entries by (from, to)", async () => {
    const t = setup();
    t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")]));
    t.engine.addFeature(plan([fill(2, "hr", "ru", "Split"), fill(2, "pl", "ru", "Kraków")]));
    t.engine.addFeature(plan([fill(3, "hr", "de", "Rijeka")]));
    expect(t.transliterate).not.toHaveBeenCalled();
    await t.engine.flush();
    expect(t.calls).toEqual([
      { texts: ["Zagreb", "Split"], options: { from: "hr", to: "ru", spelling: "established" } },
      { texts: ["Zagreb", "Rijeka"], options: { from: "hr", to: "de", spelling: "established" } },
      { texts: ["Kraków"], options: { from: "pl", to: "ru", spelling: "established" } },
    ]);
    expect(t.writes).toEqual([
      {
        entries: [
          {
            osmType: "N",
            osmId: 1,
            tags: { "name:ru:x-translit": "Zagreb@ru", "name:de:x-translit": "Zagreb@de" },
          },
          { osmType: "N", osmId: 2, tags: { "name:ru:x-translit": "Split@ru" } },
          { osmType: "N", osmId: 3, tags: { "name:de:x-translit": "Rijeka@de" } },
        ],
      },
    ]);
    await t.engine.flush();
    expect(t.transliterate).toHaveBeenCalledTimes(3);
    expect(t.write).toHaveBeenCalledTimes(1);
  });

  it("never flushes by itself, however much is queued", async () => {
    const t = setup();
    for (const [index, name] of HR_NAMES.entries()) {
      t.engine.addFeature(
        plan(
          [fill(index + 1, "hr", "ru", name)],
          [direct(index + 1, "name:hr:x-translit", name, "hr")],
        ),
      );
    }
    await delay(5);
    expect(t.transliterate).not.toHaveBeenCalled();
    expect(t.write).not.toHaveBeenCalled();
    await t.engine.flush();
    expect(t.calls).toHaveLength(1);
    expect(t.writes).toHaveLength(1);
    expect(t.writes[0].entries).toHaveLength(HR_NAMES.length);
  });

  it("flush drains every bucket and the direct-write queue and waits for the write", async () => {
    const t = setup({ writeDelay: 15 });
    t.engine.addFeature(
      plan(
        [fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")],
        [direct(1, "name:hr:x-translit", "Zagreb", "hr")],
      ),
    );
    t.engine.addFeature(
      plan([fill(2, "pl", "ru", "Kraków")], [direct(2, "name:sr-Latn:x-translit", "Kraków", "sr")]),
    );
    await t.engine.flush();
    expect(keysOf(t.writes)).toEqual([
      "name:ru:x-translit",
      "name:de:x-translit",
      "name:hr:x-translit",
      "name:sr-Latn:x-translit",
    ]);
    expect(t.completed).toHaveLength(1);
    await t.engine.flush();
    expect(t.transliterate).toHaveBeenCalledTimes(3);
    expect(t.write).toHaveBeenCalledTimes(1);
  });

  it("calls transliterate once per bucket for the whole batch and pairs results with targets by index", async () => {
    const t = setup({
      transliterate: async texts => texts.map((text, index) => `${index}:${text.toUpperCase()}`),
    });
    for (const [index, name] of HR_NAMES.slice(0, 5).entries()) {
      t.engine.addFeature(plan([fill(10 + index, "hr", "ru", name)]));
    }
    await t.engine.flush();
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
        tags: { "name:ru:x-translit": `${index}:${name.toUpperCase()}` },
      })),
    );
  });

  it("normalizes each fill's text before validating and queueing it", async () => {
    const t = setup();
    t.engine.addFeature(plan([fill(1, "hr", "ru", "  Grac\u030Cac  ")]));
    await t.engine.flush();
    expect(t.calls[0].texts).toEqual(["Gračac"]);
  });

  it("stores bucket targets as { osmType, osmId } only, and writes entries without a language", async () => {
    expectTypeOf<BucketTarget>().toEqualTypeOf<{ osmType: OsmType; osmId: number }>();
    const t = setup();
    t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb", "name:ru:x-translit", "W")]));
    await t.engine.flush();
    expect(t.writes[0].entries).toEqual([
      { osmType: "W", osmId: 1, tags: { "name:ru:x-translit": "Zagreb@ru" } },
    ]);
    expect(Object.keys(t.writes[0].entries[0]).sort()).toEqual(["osmId", "osmType", "tags"]);
  });

  it("puts two targets of one feature in different scripts into different buckets, each with its own source", async () => {
    const t = setup();
    t.engine.addFeature(plan([fill(1, "en", "de", "Lakeview"), fill(1, "ru", "bg", "Москва")]));
    await t.engine.flush();
    expect(t.calls.map(({ texts, options }) => [texts, options.from, options.to])).toEqual([
      [["Lakeview"], "en", "de"],
      [["Москва"], "ru", "bg"],
    ]);
    expect(t.writes[0].entries).toEqual([
      {
        osmType: "N",
        osmId: 1,
        tags: { "name:de:x-translit": "Lakeview@de", "name:bg:x-translit": "Москва@bg" },
      },
    ]);
  });

  it("puts a step-4 sr fill into the ordinary (from, 'sr') bucket", async () => {
    const t = setup();
    t.engine.addFeature(plan([fill(1, "hr", "sr", "Zagreb", "name:sr-Latn:x-translit")]));
    t.engine.addFeature(plan([fill(2, "hr", "sr", "Split", "name:sr-Latn:x-translit")]));
    await t.engine.flush();
    expect(t.calls).toEqual([
      { texts: ["Zagreb", "Split"], options: { from: "hr", to: "sr", spelling: "established" } },
    ]);
    expect(t.writes).toEqual([
      {
        entries: [
          { osmType: "N", osmId: 1, tags: { "name:sr-Latn:x-translit": "Zagreb@sr" } },
          { osmType: "N", osmId: 2, tags: { "name:sr-Latn:x-translit": "Split@sr" } },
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
    t.engine.addFeature(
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
    expect(await t.engine.flush()).toEqual({
      ...NO_SKIPS,
      validation: 2,
      totals: { de: 1 },
    });
    expect(validateSpy).toHaveBeenCalledTimes(3);
    expect(t.calls.map(call => [call.options.from, call.options.to])).toEqual([["hr", "de"]]);
    expect(t.engine.getSkipCounts()).toEqual({ ...NO_SKIPS, validation: 2 });
  });

  it("does not check direct writes", async () => {
    const t = setup();
    validateSpy.mockClear();
    t.engine.addFeature(plan([], [direct(1, "name:en:x-translit", "Москва", "en")]));
    await t.engine.flush();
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
      t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name)]));
    }
    expect(await t.engine.flush()).toMatchObject({ emptyResult: 2, transliterationError: 0 });
    expect(t.writes).toEqual([
      {
        entries: [
          { osmType: "N", osmId: 1, tags: { "name:ru:x-translit": "Zagreb@ru" } },
          { osmType: "N", osmId: 4, tags: { "name:ru:x-translit": "Osijek@ru" } },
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
        t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name)]));
      }
      await t.engine.flush();
      expect(idsOf(t.writes[0])).toEqual([1, 3]);
      expect(t.engine.getSkipCounts()).toMatchObject({ emptyResult: 1, transliterationError: 0 });
      expect(t.warnings).toEqual([]);
    },
  );

  it("writes nothing for a bucket whose results are all blank, and nothing at all when nothing is left", async () => {
    const t = setup({
      transliterate: async (texts, options) =>
        texts.map(text => (options.to === "ru" ? " " : tag(text, options))),
    });
    t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")]));
    t.engine.addFeature(plan([fill(2, "hr", "ru", "Split")]));
    await t.engine.flush();
    expect(t.writes).toEqual([
      { entries: [{ osmType: "N", osmId: 1, tags: { "name:de:x-translit": "Zagreb@de" } }] },
    ]);
    expect(t.engine.getSkipCounts().emptyResult).toBe(2);
    expect(t.engine.getTotals()).toEqual({ de: 1 });
    t.engine.addFeature(plan([fill(3, "hr", "ru", "Rijeka")]));
    expect(await t.engine.flush()).toEqual({ ...NO_SKIPS, emptyResult: 1, totals: {} });
    expect(t.write).toHaveBeenCalledTimes(1);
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
        t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name)]));
      }
      await expect(t.engine.flush()).resolves.toEqual({ ...NO_SKIPS, totals: { ru: 3 } });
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
        "write 1,2,3",
      ]);
      expect(t.writes).toEqual([
        {
          entries: [
            { osmType: "N", osmId: 1, tags: { "name:ru:x-translit": "one:Zagreb" } },
            { osmType: "N", osmId: 2, tags: { "name:ru:x-translit": "one:Split" } },
            { osmType: "N", osmId: 3, tags: { "name:ru:x-translit": "one:Rijeka" } },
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
        t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name, "name:ru:x-translit", "W")]));
      }
      await expect(t.engine.flush()).resolves.toEqual({
        ...NO_SKIPS,
        transliterationError: 1,
        transliterationErrorsByPair: { "hr->ru": 1 },
        totals: { ru: 4 },
      });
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
    t.engine.addFeature(plan([fill(7, "hr", "ru", long)]));
    await t.engine.flush();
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
        t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name)]));
      }
      await t.engine.flush();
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
      t.engine.addFeature(
        plan([fill(index + 1, "hr", "ru", name), fill(index + 1, "hr", "de", name)]),
      );
    }
    await expect(t.engine.flush()).resolves.toMatchObject({ transliterationError: 12 });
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

    t.engine.addFeature(plan([fill(13, "hr", "ru", "Vukovar")]));
    t.engine.addFeature(plan([fill(14, "hr", "ru", "Dubrovnik")]));
    t.engine.addFeature(plan([fill(15, "pl", "ru", "Kraków")]));
    expect(await t.engine.flush()).toMatchObject({
      transliterationError: 3,
      transliterationErrorsByPair: { "hr->ru": 2, "pl->ru": 1 },
    });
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
    t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb")]));
    t.engine.addFeature(plan([fill(2, "hr", "ru", "Split")]));
    await expect(t.engine.flush()).rejects.toBe(unavailable);
    expect(t.calls.filter(call => call.options.to === "ru")).toHaveLength(1);
    expect(t.write).not.toHaveBeenCalled();
    expect(t.engine.getSkipCounts()).toEqual(NO_SKIPS);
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
      t.engine.addFeature(plan([fill(index + 1, "hr", "ru", name)]));
    }
    await expect(t.engine.flush()).rejects.toBe(unavailable);
    expect(t.calls.map(call => call.texts)).toEqual([["Zagreb", "Split", "Rijeka"], ["Zagreb"]]);
    expect(t.write).not.toHaveBeenCalled();
    expect(t.engine.getSkipCounts().transliterationError).toBe(0);
    expect(t.warnings).toHaveLength(1);
  });
});

describe("direct-write queue", () => {
  it("writes Serbian values and copy-backs without transliterating", async () => {
    const t = setup();
    t.engine.addFeature(plan([], hrMixedWrites(1)));
    t.engine.addFeature(plan([], [direct(2, "name:hr:x-translit", "Zagreb", "hr")]));
    t.engine.addFeature(plan([], [direct(3, "name:en:x-translit", "Lakeview", "en")]));
    await t.engine.flush();
    expect(t.writes).toEqual([
      {
        entries: [
          {
            osmType: "N",
            osmId: 1,
            tags: { "name:hr:x-translit": "Gračac", "name:sr-Latn:x-translit": "Gračac" },
          },
          { osmType: "N", osmId: 2, tags: { "name:hr:x-translit": "Zagreb" } },
          { osmType: "N", osmId: 3, tags: { "name:en:x-translit": "Lakeview" } },
        ],
      },
    ]);
    expect(t.transliterate).not.toHaveBeenCalled();
    expect(t.engine.getTotals()).toEqual({ hr: 2, sr: 1, en: 1 });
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
      t.engine.addFeature(plan([], directWrites));
      await t.engine.flush();
      expect(keysOf(t.writes)).toEqual([...new Set(directWrites.map(entry => entry.key))]);
      for (const entry of directWrites) {
        expect(entry.key).toMatch(/^name:[a-z]+(-Latn)?:x-translit$/);
        expect(valuesOf(t.writes[0], entry.key)).toContainEqual([entry.osmId, entry.value]);
      }
    }
    expect(planned).toBeGreaterThan(0);
  });
});

describe("one write per flush", () => {
  it("lists each feature once, with every key it gets: the buckets' first, then its direct writes", async () => {
    const t = setup({
      transliterate: async (texts, options) => {
        await delay(options.to === "ru" ? 20 : 1);
        return texts.map(text => tag(text, options));
      },
    });
    t.engine.addFeature(
      plan(
        [fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")],
        [
          direct(1, "name:sr-Latn:x-translit", "Zagreb", "sr"),
          direct(1, "name:hr:x-translit", "Zagreb", "hr"),
        ],
      ),
    );
    t.engine.addFeature(plan([fill(2, "hr", "de", "Split")], hrMixedWrites(2)));
    await t.engine.flush();
    expect(t.write).toHaveBeenCalledTimes(1);
    expect(idsOf(t.writes[0])).toEqual([1, 2]);
    expect(Object.keys(t.writes[0].entries[0].tags)).toEqual([
      "name:ru:x-translit",
      "name:de:x-translit",
      "name:sr-Latn:x-translit",
      "name:hr:x-translit",
    ]);
    expect(t.writes[0].entries[1].tags).toEqual({
      "name:de:x-translit": "Split@de",
      "name:hr:x-translit": "Gračac",
      "name:sr-Latn:x-translit": "Gračac",
    });
  });

  it("keeps the first value when one feature gets one key twice", async () => {
    const t = setup();
    t.engine.addFeature(
      plan(
        [fill(1, "hr", "sr", "Zagreb", "name:sr-Latn:x-translit")],
        [direct(1, "name:sr-Latn:x-translit", "Beograd", "sr")],
      ),
    );
    await t.engine.flush();
    expect(t.writes[0].entries).toEqual([
      { osmType: "N", osmId: 1, tags: { "name:sr-Latn:x-translit": "Zagreb@sr" } },
    ]);
  });

  it("starts the transliterate calls of one flush without waiting for each other", async () => {
    const t = setup({
      transliterate: async (texts, options) => {
        await delay(5);
        return texts.map(text => tag(text, options));
      },
    });
    t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Rijeka")]));
    await t.engine.flush();
    expect(t.events).toEqual([
      "start Zagreb",
      "start Rijeka",
      "end Zagreb",
      "end Rijeka",
      "write 1",
    ]);
  });

  it("takes what is queued when flush is called: later features go to the next flush", async () => {
    const t = setup({ writeDelay: 5 });
    t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb")]));
    const first = t.engine.flush();
    t.engine.addFeature(plan([fill(2, "hr", "ru", "Split")], hrMixedWrites(2)));
    const second = t.engine.flush();
    expect(await first).toEqual({ ...NO_SKIPS, totals: { ru: 1 } });
    expect(await second).toEqual({ ...NO_SKIPS, totals: { ru: 1, hr: 1, sr: 1 } });
    expect(t.writes.map(idsOf)).toEqual([[1], [2]]);
  });

  it("runs flushes one at a time, in the order they were asked for", async () => {
    const t = setup({
      writeDelay: 5,
      transliterate: async (texts, options) => {
        await delay(texts[0] === "Zagreb" ? 10 : 1);
        return texts.map(text => tag(text, options));
      },
    });
    t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb")]));
    const first = t.engine.flush();
    t.engine.addFeature(plan([fill(2, "hr", "ru", "Split")]));
    const second = t.engine.flush();
    await Promise.all([first, second]);
    expect(t.events).toEqual([
      "start Zagreb",
      "end Zagreb",
      "write 1",
      "start Split",
      "end Split",
      "write 2",
    ]);
    expect(t.maxInFlight()).toBe(1);
  });

  it("rejects with a failed write's error and counts nothing for it; the next flush still runs", async () => {
    const t = setup({ failWrite: batch => idsOf(batch).includes(1) });
    t.engine.addFeature(plan([fill(1, "hr", "ru", "Zagreb")], hrMixedWrites(1)));
    const failed = t.engine.flush();
    t.engine.addFeature(plan([fill(2, "hr", "ru", "Split")]));
    const next = t.engine.flush();
    await expect(failed).rejects.toThrow("write failed");
    expect(await next).toEqual({ ...NO_SKIPS, totals: { ru: 1 } });
    expect(t.engine.getTotals()).toEqual({ ru: 1 });
  });
});

describe("totals", () => {
  it("credits each key's count to its language, per flush and in all", async () => {
    const counts: Record<string, number> = {
      "name:ru:x-translit": 3,
      "name:de:x-translit": 8,
      "name:hr:x-translit": 2,
      "name:en:x-translit": 4,
      "name:sr-Latn:x-translit": 5,
    };
    const t = setup({ rows: () => counts });
    t.engine.addFeature(
      plan([fill(1, "hr", "ru", "Zagreb"), fill(1, "hr", "de", "Zagreb")], hrMixedWrites(1)),
    );
    t.engine.addFeature(
      plan(
        [],
        [
          direct(2, "name:en:x-translit", "Lakeview", "en"),
          direct(2, "name:sr-Latn:x-translit", "Beograd", "sr"),
        ],
      ),
    );
    expect(await t.engine.flush()).toEqual({
      ...NO_SKIPS,
      totals: { ru: 3, de: 8, hr: 2, en: 4, sr: 5 },
    });
    expect(await t.engine.flush()).toEqual({ ...NO_SKIPS, totals: {} });
    expect(t.engine.getTotals()).toEqual({ ru: 3, de: 8, hr: 2, en: 4, sr: 5 });
  });
});
