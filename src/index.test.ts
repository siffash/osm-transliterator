import {
  type Language,
  languages,
  transliterate as libraryTransliterate,
  spellingAffects,
  validateLanguage,
} from "transliterate-any-to-any";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_NAMES, type FixtureName, loadFixture } from "../test/fixtures";
import { findChainDefaultLanguage } from "./core/boundary-index";
import { analyzeGaps } from "./core/gap-analyzer";
import {
  resolveSourceLanguage,
  type SourceLanguage,
  SUPPORTED_LANGUAGES,
} from "./core/language-resolver";
import {
  createTransliterationEngine,
  type Transliterate,
  type TransliterationEngine,
  type WriteBatch,
} from "./core/transliteration-engine";
import {
  type BoundaryChainItem,
  type DirectWrite,
  type Feature,
  type FeatureLocation,
  type Fill,
  type PipelineOptions,
  type PipelineResult,
  planFeature,
} from "./index";

vi.mock("./core/boundary-index", async importOriginal => {
  const actual = await importOriginal<typeof import("./core/boundary-index")>();
  return { ...actual, findChainDefaultLanguage: vi.fn(actual.findChainDefaultLanguage) };
});

vi.mock("./core/language-resolver", async importOriginal => {
  const actual = await importOriginal<typeof import("./core/language-resolver")>();
  return { ...actual, resolveSourceLanguage: vi.fn(actual.resolveSourceLanguage) };
});

vi.mock("./core/gap-analyzer", async importOriginal => {
  const actual = await importOriginal<typeof import("./core/gap-analyzer")>();
  return { ...actual, analyzeGaps: vi.fn(actual.analyzeGaps) };
});

const chainSpy = vi.mocked(findChainDefaultLanguage);
const resolverSpy = vi.mocked(resolveSourceLanguage);
const gapsSpy = vi.mocked(analyzeGaps);

beforeEach(() => {
  chainSpy.mockClear();
  resolverSpy.mockClear();
  gapsSpy.mockClear();
});

const lastSource = (): SourceLanguage | undefined => {
  const results = resolverSpy.mock.results;
  const last = results[results.length - 1];
  if (last?.type !== "return") throw new Error("resolveSourceLanguage did not return");
  return last.value;
};

const DEFAULT: PipelineOptions = {};

const SR = "name:sr-Latn:x-translit";

const marker = (language: string): string =>
  language === "sr" ? SR : `name:${language}:x-translit`;

const languageOfKey = (key: string): string =>
  key.slice("name:".length).replace(/(-Latn)?:x-translit$/, "");

const LATIN_LANGUAGES = SUPPORTED_LANGUAGES.filter(code => languages[code].script === "Latn");

const FIVE: readonly Language[] = ["az", "lt", "lv", "sq", "sr"];

const LATIN_OUTSIDE_FIVE = LATIN_LANGUAGES.filter(code => !FIVE.includes(code));

const feature = (tags: Record<string, string>, osmId = -100): Feature => ({
  osmType: "N",
  osmId,
  tags,
});

const region = (defaultLanguage: string): FeatureLocation => ({
  chain: [{ id: "R-900", defaultLanguage }],
});

const planFixture = (name: FixtureName, options: PipelineOptions = DEFAULT): PipelineResult => {
  const fx = loadFixture(name);
  return planFeature(fx.feature, fx.location, options);
};

const targetsOf = (fills: Fill[]): string[] => fills.map(fill => fill.toLanguage);

const fromLanguagesOf = (fills: Fill[]): Set<string> =>
  new Set(fills.map(fill => fill.fromLanguage));

const keysOf = (writes: DirectWrite[]): string[] => writes.map(write => write.key);

const expectSameMembers = (actual: readonly string[], expected: readonly string[]) =>
  expect([...actual].sort()).toEqual([...expected].sort());

const featureId = ({ osmType, osmId }: { osmType: string; osmId: number }) => `${osmType}${osmId}`;

type Run = {
  engine: TransliterationEngine;
  batches: WriteBatch[];
  changedRows: Record<string, number>[];
  written: Map<string, Map<string, string>>;
};

type Tags = Record<string, Record<string, string>>;

const runEngine = async (
  results: PipelineResult[],
  transliterate: Transliterate,
  tags: Tags = {},
): Promise<Run> => {
  const batches: WriteBatch[] = [];
  const changedRows: Record<string, number>[] = [];
  const written = new Map<string, Map<string, string>>();
  const engine = createTransliterationEngine({
    transliterate,
    write: async batch => {
      batches.push(batch);
      const changed: Record<string, number> = {};
      for (const entry of batch.entries) {
        const id = featureId(entry);
        const row = (tags[id] ??= {});
        for (const [key, value] of Object.entries(entry.tags)) {
          if (row[key] !== undefined) continue;
          row[key] = value;
          let values = written.get(key);
          if (!values) written.set(key, (values = new Map()));
          values.set(id, value);
          changed[key] = (changed[key] ?? 0) + 1;
        }
      }
      changedRows.push(changed);
      return changed;
    },
    warn: () => undefined,
  });
  for (const result of results) engine.addFeature(result);
  await engine.flush();
  return { engine, batches, changedRows, written };
};

const valueWritten = (run: Run, key: string, osmType: string, osmId: number) =>
  run.written.get(key)?.get(`${osmType}${osmId}`);

const tagTransliterate: Transliterate = async (texts, { to }) => texts.map(text => `${text}@${to}`);

describe("planFeature", () => {
  it("is exported with the Section 7.1 types", () => {
    const chain: BoundaryChainItem[] = [{ id: "R1", defaultLanguage: "hr" }];
    const location: FeatureLocation = { chain };
    const result: PipelineResult = planFeature(feature({ name: "Zagreb" }), location, DEFAULT);
    const fills: Fill[] = result.fills;
    const writes: DirectWrite[] = result.directWrites;
    expect(typeof planFeature).toBe("function");
    expect(fills.length).toBeGreaterThan(0);
    expect(writes.map(write => write.key)).toEqual(["name:hr:x-translit"]);
    expect(result.noPrimarySource).toBe(false);
  });

  it("walks the chain once per feature and hands the result to Tasks 5 and 6", () => {
    const { feature: f, location } = loadFixture("montreal");
    const options: PipelineOptions = { targetLangs: ["it", "sr"] };
    planFeature(f, location, options);
    expect(chainSpy).toHaveBeenCalledTimes(1);
    expect(chainSpy).toHaveBeenCalledWith(location.chain);
    expect(chainSpy.mock.results[0]).toEqual({ type: "return", value: "fr" });
    expect(resolverSpy).toHaveBeenCalledTimes(1);
    expect(resolverSpy).toHaveBeenCalledWith(f, "fr", "ca");
    expect(gapsSpy).toHaveBeenCalledTimes(1);
    expect(gapsSpy).toHaveBeenCalledWith(f, lastSource(), "fr", options);
    expect(lastSource()).toEqual({ language: "fr", text: "Montréal" });
  });

  it("passes an empty chain on as no region", () => {
    const f = feature({ name: "Zagreb" });
    planFeature(f, { chain: [] }, DEFAULT);
    expect(resolverSpy).toHaveBeenCalledWith(f, undefined, undefined);
    expect(gapsSpy).toHaveBeenCalledWith(f, lastSource(), undefined, DEFAULT);
  });

  it("runs Task 6 even when Task 5 finds nothing", () => {
    const { feature: f } = loadFixture("hu-sr-cyrillic");
    const result = planFeature(f, region("hu"), DEFAULT);
    expect(lastSource()).toBeUndefined();
    expect(gapsSpy).toHaveBeenCalledTimes(1);
    expect(gapsSpy).toHaveBeenCalledWith(f, undefined, "hu", DEFAULT);
    expect(result.noPrimarySource).toBe(true);
  });

  it("is pure: same input, same output, input untouched", () => {
    const { feature: f, location } = loadFixture("hr-mixed");
    const before = structuredClone({ f, location });
    const first = planFeature(f, location, DEFAULT);
    expect(planFeature(f, location, DEFAULT)).toEqual(first);
    expect({ f, location }).toEqual(before);
  });

  it("checks the feature's own default_language before the chain, in Tasks 5 and 6", () => {
    const tags = {
      boundary: "administrative",
      default_language: "sr",
      name: "Нови Сад",
    };
    const result = planFeature(feature(tags), region("hu"), DEFAULT);
    expect(result.noPrimarySource).toBe(false);
    expect(lastSource()).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
    expect(fromLanguagesOf(result.fills)).toEqual(new Set(["sr"]));
    expect(keysOf(result.directWrites)).toEqual([SR]);
    const ignored = planFeature(feature({ ...tags, boundary: "political" }), region("hu"), DEFAULT);
    expect(fromLanguagesOf(ignored.fills)).not.toContain("sr");
    expect(keysOf(ignored.directWrites)).not.toContain(SR);
  });

  it("uses the chain when the feature's own default_language is blank", () => {
    const tags = { boundary: "administrative", default_language: " ", name: "Нови Сад" };
    const result = planFeature(feature(tags), region("sr"), DEFAULT);
    expect(fromLanguagesOf(result.fills)).toEqual(new Set(["sr"]));
    expect(keysOf(result.directWrites)).toEqual([SR]);
  });
});

describe("Montreal end to end", () => {
  it("resolves to fr through Quebec's default_language", () => {
    const result = planFixture("montreal");
    expect(result.noPrimarySource).toBe(false);
    expectSameMembers(targetsOf(result.fills), [
      "bs",
      "cs",
      "hu",
      "is",
      "it",
      "lb",
      "mt",
      "no",
      "ro",
      "sl",
      "sv",
      "vi",
    ]);
    for (const fill of result.fills) {
      expect(fill).toEqual({
        osmType: "N",
        osmId: 299790200,
        fromLanguage: "fr",
        toLanguage: fill.toLanguage,
        text: "Montréal",
        key: marker(fill.toLanguage),
      });
    }
    expect(result.directWrites).toEqual([
      { osmType: "N", osmId: 299790200, key: SR, value: "Montreal", countsFor: "sr" },
    ]);
  });

  it("reaches fr only through the chain", () => {
    const { feature: f, location } = loadFixture("montreal");
    const quebec = location.chain.map(item =>
      item.id === "R61549" ? { id: item.id } : { ...item },
    );
    const result = planFeature(f, { ...location, chain: quebec }, DEFAULT);
    expect(fromLanguagesOf(result.fills)).toEqual(new Set(["en"]));
  });

  it("keeps only the requested targets", () => {
    const result = planFixture("montreal", { targetLangs: ["it", "en"] });
    expect(targetsOf(result.fills)).toEqual(["it"]);
    expect(result.directWrites).toEqual([]);
  });
});

describe("russian-town end to end", () => {
  it("fills every target from ru and writes each language's own form", async () => {
    const result = planFixture("russian-town");
    expect(result.noPrimarySource).toBe(false);
    expect(fromLanguagesOf(result.fills)).toEqual(new Set(["ru"]));
    const latinFills = result.fills.filter(
      fill => languages[fill.toLanguage as Language].script === "Latn",
    );
    expect(targetsOf(latinFills)).toEqual(expect.arrayContaining(["fr", "pl", "lt", "cs"]));
    for (const fill of latinFills) expect(fill.fromLanguage).toBe("ru");
    expect(targetsOf(result.fills)).not.toContain("en");
    expect(targetsOf(result.fills)).not.toContain("de");

    const run = await runEngine([result], libraryTransliterate);
    const written = Object.fromEntries(
      ["fr", "pl", "lt", "cs"].map(to => [to, valueWritten(run, marker(to), "N", -7)]),
    );
    console.log("russian-town ru → fr, pl, lt, cs:", written);
    expect(written).toEqual({
      fr: "Iaroslavl",
      pl: "Jarosławl",
      lt: "Jaroslavl",
      cs: "Jaroslavl",
    });
    for (const to of ["fr", "pl"]) {
      expect(written[to]).not.toBe("Yaroslavl");
      expect(written[to]).not.toBe("Jaroslawl");
    }
    expect(run.written.has(marker("en"))).toBe(false);
    expect(run.written.has(marker("de"))).toBe(false);
  });
});

describe("copies end to end", () => {
  it("fills from Tier 3's detected language as from any other, with a copy-back for it", () => {
    const result = planFixture("copies");
    expect(result.noPrimarySource).toBe(false);
    expect(lastSource()).toEqual({ language: "en", text: "Brzeg" });
    expect(fromLanguagesOf(result.fills)).toEqual(new Set(["en"]));
    expect(result.directWrites).toEqual([
      {
        osmType: "N",
        osmId: -6,
        key: "name:en:x-translit",
        value: "Brzeg",
        countsFor: "en",
      },
    ]);
    const skipped = new Set(["en", "pl", "fi", "tr"]);
    expectSameMembers(
      targetsOf(result.fills),
      SUPPORTED_LANGUAGES.filter(code => !skipped.has(code)),
    );
  });

  it("writes the Latin-script targets outside the five unchanged", async () => {
    const result = planFixture("copies");
    const run = await runEngine([result], libraryTransliterate);
    const latinTargets = targetsOf(result.fills).filter(code =>
      LATIN_OUTSIDE_FIVE.includes(code as Language),
    );
    expect(latinTargets).toEqual(expect.arrayContaining(["fr", "de", "it"]));
    for (const to of latinTargets) expect(valueWritten(run, marker(to), "N", -6)).toBe("Brzeg");
  });
});

describe("the library's established rule", () => {
  const texts = [loadFixture("copies").feature.tags.name, "Kraków", "Göteborg", "Montréal", "Łódź"];

  it("leaves Latin text unchanged between Latin-script languages outside the five", async () => {
    let checked = 0;
    for (const text of texts) {
      for (const from of LATIN_LANGUAGES) {
        if (!validateLanguage(from, text)) continue;
        for (const to of LATIN_OUTSIDE_FIVE) {
          if (to === from) continue;
          const result = await libraryTransliterate(text, { from, to, spelling: "established" });
          expect(result, `${text}: ${from} → ${to}`).toBe(text);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(texts.length * LATIN_OUTSIDE_FIVE.length);
  });

  it("re-spells Latin text from a Latin-script language outside the five into exactly the five", () => {
    const from = "pl";
    expect(FIVE).not.toContain(from);
    const unaffected = LATIN_LANGUAGES.filter(to => to !== from && !spellingAffects({ from, to }));
    expect([...unaffected].sort()).toEqual([...FIVE].sort());
  });
});

describe("the country fallback", () => {
  it("takes pl from the bare name, copies it as is, and fills from pl", () => {
    const location: FeatureLocation = { chain: [{ id: "R-901" }], countryCode: "pl" };
    const result = planFeature(feature({ place: "town", name: "Łódź" }), location, DEFAULT);
    expect(result.noPrimarySource).toBe(false);
    expect(lastSource()).toEqual({ language: "pl", text: "Łódź" });
    const plEntries = [
      ...result.fills.filter(fill => fill.key === marker("pl")),
      ...result.directWrites.filter(write => write.key === marker("pl")),
    ];
    expect(plEntries).toEqual([
      {
        osmType: "N",
        osmId: -100,
        key: "name:pl:x-translit",
        value: "Łódź",
        countsFor: "pl",
      },
    ]);
    expect(fromLanguagesOf(result.fills)).toEqual(new Set(["pl"]));
    const lt = result.fills.find(fill => fill.toLanguage === "lt");
    expect(lt).toEqual({
      osmType: "N",
      osmId: -100,
      fromLanguage: "pl",
      toLanguage: "lt",
      text: "Łódź",
      key: "name:lt:x-translit",
    });
  });
});

describe("hu-sr-cyrillic end to end", () => {
  it("takes sr from attempt (c) and writes the Latin conversion", async () => {
    const result = planFixture("hu-sr-cyrillic");
    expect(result.noPrimarySource).toBe(false);
    expect(lastSource()).toEqual({
      language: "sr",
      text: "Đurđevo",
    });
    expect(result.directWrites).toEqual([
      { osmType: "N", osmId: -2, key: SR, value: "Đurđevo", countsFor: "sr" },
    ]);
    expect(targetsOf(result.fills)).not.toContain("sr");
    expect(fromLanguagesOf(result.fills)).toEqual(new Set(["sr"]));
    expectSameMembers(
      targetsOf(result.fills),
      SUPPORTED_LANGUAGES.filter(code => code !== "sr"),
    );

    const run = await runEngine([result], libraryTransliterate);
    expect(valueWritten(run, marker("hu"), "N", -2)).toBe("Đurđevo");
    expect(valueWritten(run, marker("de"), "N", -2)).toBe("Đurđevo");
    expect(valueWritten(run, marker("ru"), "N", -2)).toBe("Джурджево");
  });
});

describe("a whole-feature skip writes nothing", () => {
  const expectConsistent = (result: PipelineResult) => {
    if (result.noPrimarySource) {
      expect(result.fills).toEqual([]);
      expect(result.directWrites).toEqual([]);
    }
  };

  const expectSkip = (result: PipelineResult) => {
    expect(result).toEqual({ fills: [], directWrites: [], noPrimarySource: true });
  };

  it.each(FIXTURE_NAMES)("holds for fixture %s", name => {
    expectConsistent(planFixture(name));
  });

  it("holds for every fixture without its location and in a hu-only region", () => {
    let skips = 0;
    for (const name of FIXTURE_NAMES) {
      const { feature: f } = loadFixture(name);
      for (const location of [{ chain: [] }, region("hu")]) {
        const result = planFeature(f, location, DEFAULT);
        expectConsistent(result);
        if (result.noPrimarySource) skips++;
      }
    }
    expect(skips).toBeGreaterThan(0);
  });

  it("holds for hu-sr-cyrillic in a hu-only region", () => {
    const { feature: f } = loadFixture("hu-sr-cyrillic");
    expectSkip(planFeature(f, region("hu"), DEFAULT));
  });

  it.each(["hu;sr", "sr;hu", "sr"])("holds for Бачка Топола / Topolya in %s", defaultLanguage => {
    const f = feature({ place: "town", name: "Бачка Топола / Topolya" });
    expectSkip(planFeature(f, region(defaultLanguage), DEFAULT));
  });

  it("holds for a feature with only name:sr=Бачка Топола / Topolya, which Tier 5 can't place", () => {
    const f = feature({ "name:sr": "Бачка Топола / Topolya" });
    expectSkip(planFeature(f, { chain: [] }, DEFAULT));
  });
});

describe("en-accented-only end to end", () => {
  const PERRON_LANE = "Joseph-Léonide Perron Lane";

  it("fills from Tier 5's guessed fr as from a known fr: Latin names unchanged, French re-spellings and readings", async () => {
    const result = planFixture("en-accented-only");
    expect(result.noPrimarySource).toBe(false);
    expect(lastSource()).toEqual({ language: "fr", text: PERRON_LANE });

    const fx = loadFixture("en-accented-only");
    const tags: Tags = { W519330802: { ...fx.feature.tags } };
    const run = await runEngine([result], libraryTransliterate, tags);
    const written = (language: string) => valueWritten(run, marker(language), "W", 519330802);

    for (const language of LATIN_OUTSIDE_FIVE) {
      expect(written(language)).toBe(PERRON_LANE);
    }
    const respelled = FIVE.map(language => [language, written(language)]);
    expect(Object.fromEntries(respelled)).toEqual({
      az: "Jozef-Leonid Peron Lan",
      lt: "Žozef Leonid Peron Lan",
      lv: "Žozef-Leonid Peron Lan",
      sq: "Zhozef-Leonid Peron Lan",
      sr: "Žozef Leonid Peron Lan",
    });
    expect(written("ru")).toBe("Жозеф-Леонид Перрон Лан");
    expect(written("ja")).toBe("ジョゼフレオニド ペロン ラーヌ");
    expect(tags.W519330802["name:en"]).toBe(PERRON_LANE);
    expect(run.engine.getTotals().en).toBe(1);
    expect(run.engine.getTotals().fr).toBe(1);
  });
});

describe("hu-sr-latin end to end", () => {
  it("detects the source; sr gets only step 4's ordinary fill from it, no Serbian direct write", () => {
    const result = planFixture("hu-sr-latin");
    expect(result.noPrimarySource).toBe(false);
    expect(lastSource()).toEqual({ language: "en", text: "Szeged" });
    expect(fromLanguagesOf(result.fills)).toEqual(new Set(["en"]));
    expect(result.directWrites).toEqual([
      {
        osmType: "N",
        osmId: -4,
        key: "name:en:x-translit",
        value: "Szeged",
        countsFor: "en",
      },
    ]);
    expect(result.fills.filter(fill => fill.toLanguage === "sr").map(fill => fill.key)).toEqual([
      SR,
    ]);
    const allKeys = [...result.fills.map(fill => fill.key), ...keysOf(result.directWrites)];
    expect(allKeys).not.toContain("name:sr");
    expect(allKeys).not.toContain("name:sr-Cyrl");
  });
});

describe("zh-mistagged-latin end to end", () => {
  it("writes the copy-back under name:zh:x-translit, beside the pinyin name:zh", () => {
    const result = planFixture("zh-mistagged-latin");
    expect(result.noPrimarySource).toBe(false);
    expect(lastSource()).toEqual({ language: "zh", text: "吉祥路" });
    const zhEntries = [
      ...result.fills.filter(fill => fill.key.startsWith("name:zh")),
      ...result.directWrites.filter(write => write.key.startsWith("name:zh")),
    ];
    expect(zhEntries).toEqual([
      {
        osmType: "W",
        osmId: 154210572,
        key: "name:zh:x-translit",
        value: "吉祥路",
        countsFor: "zh",
      },
    ]);
    expect(fromLanguagesOf(result.fills)).toEqual(new Set(["zh"]));
  });

  it("leaves the pinyin name:zh in place when the engine writes", async () => {
    const fx = loadFixture("zh-mistagged-latin");
    const tags: Tags = { W154210572: { ...fx.feature.tags } };
    const run = await runEngine([planFixture("zh-mistagged-latin")], tagTransliterate, tags);
    expect(run.batches).toHaveLength(1);
    expect(run.batches[0].entries).toHaveLength(1);
    expect(run.batches[0].entries[0]).toMatchObject({ osmType: "W", osmId: 154210572 });
    expect(
      Object.entries(run.batches[0].entries[0].tags).filter(([key]) => key.startsWith("name:zh")),
    ).toEqual([["name:zh:x-translit", "吉祥路"]]);
    expect(tags.W154210572["name:zh"]).toBe("Jíxiáng lù");
    expect(tags.W154210572["name:zh:x-translit"]).toBe("吉祥路");
    expect(run.engine.getTotals().zh).toBe(1);
  });
});

describe("Cyrillic name in a multilingual region with sr", () => {
  it.each(["sr;hu", "hu;sr"])("takes sr from the bare name in %s", async defaultLanguage => {
    const result = planFeature(feature({ name: "Нови Сад" }), region(defaultLanguage), DEFAULT);
    expect(result.noPrimarySource).toBe(false);
    expect(lastSource()).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
    expect(fromLanguagesOf(result.fills)).toEqual(new Set(["sr"]));
    for (const fill of result.fills) expect(fill.text).toBe("Novi Sad");
    expect(targetsOf(result.fills)).not.toContain("sr");
    expect(result.directWrites).toEqual([
      { osmType: "N", osmId: -100, key: SR, value: "Novi Sad", countsFor: "sr" },
    ]);

    const run = await runEngine([result], libraryTransliterate);
    for (const to of ["de", "pl", "hu"]) {
      expect(valueWritten(run, marker(to), "N", -100)).toBe("Novi Sad");
    }
    expect(valueWritten(run, marker("ru"), "N", -100)).toBe("Нови Сад");
  });
});

describe("София without a valid Serbian conversion", () => {
  it.each([
    ["a bare name in an sr region (Tier 3)", { name: "София" }, region("sr")],
    ["a tag-only name:sr-Cyrl (Tier 5)", { "name:sr-Cyrl": "София" }, { chain: [] }],
  ])("writes Sofija for sr and София for ru for %s", async (_, tags, location) => {
    const result = planFeature(feature(tags), location, DEFAULT);
    expect(lastSource()).toEqual({ language: "ru", text: "София" });
    const run = await runEngine([result], libraryTransliterate);
    expect(valueWritten(run, SR, "N", -100)).toBe("Sofija");
    expect(valueWritten(run, marker("ru"), "N", -100)).toBe("София");
    for (const values of run.written.values()) {
      for (const value of values.values()) expect(value).not.toContain("Sofiя");
    }
  });
});

describe("canonically equivalent input", () => {
  const isNameKey = (key: string) => key === "name" || key.startsWith("name:");

  const mapNames = (f: Feature, change: (value: string) => string): Feature => ({
    ...f,
    tags: Object.fromEntries(
      Object.entries(f.tags).map(([key, value]) => [key, isNameKey(key) ? change(value) : value]),
    ),
  });

  const cases: [string, () => { feature: Feature; location: FeatureLocation }][] = [
    ["montreal", () => loadFixture("montreal")],
    ["hr-mixed", () => loadFixture("hr-mixed")],
    [
      "region pl, name=Montréal",
      () => ({ feature: feature({ name: "Montréal" }), location: region("pl") }),
    ],
  ];

  it.each(cases)("gives identical output for %s", (_, load) => {
    const { feature: original, location } = load();
    const nfd = mapNames(original, value => value.normalize("NFD"));
    const spaced = mapNames(original, value => `  ${value}\t `);
    expect(Object.values(nfd.tags)).not.toEqual(Object.values(original.tags));
    const expected = planFeature(original, location, DEFAULT);
    expect(planFeature(nfd, location, DEFAULT)).toEqual(expected);
    expect(planFeature(spaced, location, DEFAULT)).toEqual(expected);
  });
});

describe("engine hand-off", () => {
  it("writes each feature once, every key a marker, totals matching the rows", async () => {
    const montreal = loadFixture("montreal");
    const hrMixed = loadFixture("hr-mixed");
    const tags: Tags = {
      [featureId(montreal.feature)]: { ...montreal.feature.tags },
      [featureId(hrMixed.feature)]: { ...hrMixed.feature.tags },
    };
    const results = [
      planFeature(montreal.feature, montreal.location, DEFAULT),
      planFeature(hrMixed.feature, hrMixed.location, DEFAULT),
    ];
    const run = await runEngine(results, tagTransliterate, tags);

    expect(run.batches).toHaveLength(1);
    const ids = run.batches[0].entries.map(featureId);
    expect(ids).toEqual([featureId(montreal.feature), featureId(hrMixed.feature)]);
    for (const entry of run.batches[0].entries) {
      for (const key of Object.keys(entry.tags)) expect(key).toBe(marker(languageOfKey(key)));
    }

    const rows = new Map<string, number>();
    for (const [key, count] of Object.entries(run.changedRows[0])) {
      const language = languageOfKey(key);
      rows.set(language, (rows.get(language) ?? 0) + count);
    }
    const totals = run.engine.getTotals();
    for (const [language, count] of Object.entries(totals)) {
      expect(count, language).toBe(rows.get(language) ?? 0);
    }
    for (const [language, count] of rows) expect(totals[language], language).toBe(count);

    expect(totals.sr).toBe(2);
    expect(totals.hr).toBe(1);
    expect(tags[featureId(hrMixed.feature)][SR]).toBe("Gračac");
    expect(tags[featureId(montreal.feature)][SR]).toBe("Montreal");
    expect(tags[featureId(montreal.feature)][marker("it")]).toBe("Montréal@it");
    expect(tags[featureId(montreal.feature)]["name:sr"]).toBe(montreal.feature.tags["name:sr"]);
  });
});
