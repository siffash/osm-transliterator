import { languages, spellingAffects, validateLanguage } from "transliterate-any-to-any";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type FixtureName, loadFixture } from "../../test/fixtures";
import { findChainDefaultLanguage } from "./boundary-index";
import {
  analyzeGaps,
  type DirectWrite,
  type Feature,
  type Fill,
  type GapAnalysis,
  RESPELLING_LATIN_TARGETS,
} from "./gap-analyzer";
import {
  cleanRegionLanguages,
  resolveSourceLanguage,
  type SourceLanguage,
  SUPPORTED_LANGUAGES,
  takesBareNameAsSerbian,
} from "./language-resolver";
import { resolveLanguageVariant } from "./name-variants";

vi.mock("./boundary-index", async importOriginal => {
  const actual = await importOriginal<typeof import("./boundary-index")>();
  return { ...actual, findChainDefaultLanguage: vi.fn(actual.findChainDefaultLanguage) };
});

vi.mock("./language-resolver", async importOriginal => {
  const actual = await importOriginal<typeof import("./language-resolver")>();
  return {
    ...actual,
    cleanRegionLanguages: vi.fn(actual.cleanRegionLanguages),
    takesBareNameAsSerbian: vi.fn(actual.takesBareNameAsSerbian),
  };
});

const chainSpy = vi.mocked(findChainDefaultLanguage);
const cleanSpy = vi.mocked(cleanRegionLanguages);
const bareNameSpy = vi.mocked(takesBareNameAsSerbian);

beforeEach(() => {
  chainSpy.mockClear();
  cleanSpy.mockClear();
  bareNameSpy.mockClear();
});

type Context = {
  region?: string;
  country?: string;
  prefixed?: boolean;
  targetLangs?: string[];
};

type Planned = GapAnalysis & { source: SourceLanguage | undefined };

const toFeature = (tags: Record<string, string>): Feature => ({ osmType: "N", osmId: -1, tags });

const planFeature = (feature: Feature, ctx: Context = {}): Planned => {
  const source = resolveSourceLanguage(feature, ctx.region, ctx.country);
  return { source, ...planWithSource(feature, source, ctx) };
};

const planWithSource = (
  feature: Feature,
  source: SourceLanguage | undefined,
  { region, prefixed = false, targetLangs }: Context = {},
): GapAnalysis => analyzeGaps(feature, source, region, { prefixed, targetLangs });

const plan = (tags: Record<string, string>, ctx: Context = {}): Planned =>
  planFeature(toFeature(tags), ctx);

const planFixture = (name: FixtureName, ctx: Context = {}): Planned => {
  const { feature, location } = loadFixture(name);
  return planFeature(feature, {
    region: findChainDefaultLanguage(location.chain),
    country: location.countryCode,
    ...ctx,
  });
};

const SERBIAN_KEYS = ["name:sr", "name:sr-Cyrl", "name:sr-Latn:x-translit", "name:sr:x-translit"];

const keysFor = (language: string): string[] =>
  language === "sr" ? SERBIAN_KEYS : [`name:${language}`, `name:${language}:x-translit`];

const fillFor = (result: GapAnalysis, language: string): Fill | undefined =>
  result.fills.find(fill => fill.toLanguage === language);

const fillsTo = (result: GapAnalysis, language: string): Fill[] =>
  result.fills.filter(fill => fill.toLanguage === language);

const writesFor = (result: GapAnalysis, language: string): DirectWrite[] =>
  result.directWrites.filter(write => keysFor(language).includes(write.key));

const entriesFor = (result: GapAnalysis, language: string) => [
  ...fillsTo(result, language),
  ...writesFor(result, language),
];

const serbianEntries = (result: GapAnalysis) => entriesFor(result, "sr");

const writeSummary = (result: GapAnalysis) =>
  result.directWrites.map(({ key, value, guarded, countsFor }) => ({
    key,
    value,
    guarded,
    countsFor,
  }));

const allValues = (result: GapAnalysis): string[] => [
  ...result.fills.map(fill => fill.text),
  ...result.directWrites.map(write => write.value),
];

const LATIN = SUPPORTED_LANGUAGES.filter(language => languages[language].script === "Latn");
const FIVE = ["az", "lt", "lv", "sq", "sr"];

describe("RESPELLING_LATIN_TARGETS", () => {
  it("equals the Latin-script targets that a Latin-script source outside the set cannot re-spell", () => {
    const from = "pl";
    expect(RESPELLING_LATIN_TARGETS.has(from)).toBe(false);
    const unaffected = LATIN.filter(to => to !== from && !spellingAffects({ from, to }));
    expect(new Set(unaffected)).toEqual(new Set(RESPELLING_LATIN_TARGETS));
    expect([...RESPELLING_LATIN_TARGETS].sort()).toEqual(FIVE);
  });
});

describe("missing targets", () => {
  const ENGLISH = { "name:en": "London" };

  it("treats a language with no name:* variant at all as missing", () => {
    const result = plan(ENGLISH, { region: "en" });
    expect(fillFor(result, "fr")).toMatchObject({ fromLanguage: "en", text: "London" });
  });

  it("never treats the primary source's own language as missing", () => {
    const result = plan(ENGLISH, { region: "en" });
    expect(entriesFor(result, "en")).toEqual([]);
  });

  it("treats a language present through resolveLanguageVariant as not missing", () => {
    const result = plan({ ...ENGLISH, "name:de-AT": "London" }, { region: "en" });
    expect(entriesFor(result, "de")).toEqual([]);
    expect(fillFor(result, "nl")).toBeDefined();
  });

  it("treats a marker-only language as present", () => {
    const tags = { ...ENGLISH, "name:ca:x-translit": "Londres" };
    expect(resolveLanguageVariant(toFeature(tags), "ca")).toBeUndefined();
    const result = plan(tags, { region: "en" });
    expect(entriesFor(result, "ca")).toEqual([]);
  });

  it("keeps sr out of the general loop whatever --target-langs says", () => {
    for (const targetLangs of [undefined, ["sr"], ["sr", "fr"]]) {
      const missing = plan(ENGLISH, { region: "en", targetLangs });
      expect(fillsTo(missing, "sr")).toEqual([
        expect.objectContaining({ fromLanguage: "en", key: "name:sr" }),
      ]);
      const converted = plan({ ...ENGLISH, "name:sr": "Лондон" }, { region: "en", targetLangs });
      expect(fillsTo(converted, "sr")).toEqual([]);
      const done = plan({ ...ENGLISH, "name:sr": "London" }, { region: "en", targetLangs });
      expect(serbianEntries(done)).toEqual([]);
    }
  });

  it("limits the targets to --target-langs without limiting the sources", () => {
    const result = plan(
      { "name:ru": "Москва", "name:en": "Moscow" },
      { region: "ru", targetLangs: ["fr", "uk"] },
    );
    expect(result.source).toMatchObject({ language: "ru" });
    expect(result.fills.map(fill => fill.toLanguage).sort()).toEqual(["fr", "uk"]);
    expect(result.fills.every(fill => fill.fromLanguage === "ru")).toBe(true);
    expect(result.directWrites).toEqual([]);
  });

  it("gives no entry at all when there is no primary source", () => {
    const result = plan({ "name:xx": "Something" });
    expect(result.source).toBeUndefined();
    expect(result).toMatchObject({ fills: [], directWrites: [] });
  });
});

describe("Section 3.4: the name:sr decision", () => {
  describe("the outcomes", () => {
    it("(a) writes nothing when an existing tag is already valid Latin", () => {
      const result = plan({ name: "Београд", "name:sr": "Beograd" }, { region: "sr" });
      expect(serbianEntries(result)).toEqual([]);
    });

    it.each([false, true])(
      "(b) writes nothing beside name:sr-Latn:x-translit (prefixed: %s)",
      prefixed => {
        const result = plan(
          { name: "Београд", "name:sr": "Београд", "name:sr-Latn:x-translit": "Beograd" },
          { region: "sr", prefixed },
        );
        expect(result.source).toBeDefined();
        expect(serbianEntries(result)).toEqual([]);
      },
    );

    it("(c) converts a Cyrillic name:sr* tag and writes it", () => {
      const result = plan({ "name:sr": "Београд" });
      expect(writeSummary(result)).toEqual([
        { key: "name:sr-Cyrl", value: "Београд", guarded: true, countsFor: null },
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
      expect(fillsTo(result, "sr")).toEqual([]);
    });

    it.each(["sr", "sr;hu", "hu;sr"])("(d) converts a Cyrillic bare name in region %s", region => {
      const result = plan({ name: "Нови Сад" }, { region });
      expect(writeSummary(result)).toEqual([
        { key: "name:sr-Cyrl", value: "Нови Сад", guarded: true, countsFor: null },
        { key: "name:sr", value: "Novi Sad", guarded: false, countsFor: "sr" },
      ]);
      expect(fillsTo(result, "sr")).toEqual([]);
    });

    it("(e) writes a Latin bare name as-is in a single-language sr region", () => {
      const result = plan({ name: "Beograd" }, { region: "sr" });
      expect(result.source).toEqual({
        language: "sr",
        text: "Beograd",
        sourceKind: "regionBareName",
      });
      expect(writeSummary(result)).toEqual([
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
      expect(fillsTo(result, "sr")).toEqual([]);
    });

    it.each(["hu;sr", "sr;hu"])(
      "(f) does not write a Latin bare name to name:sr in region %s; step 4 decides",
      region => {
        const result = plan({ name: "Szeged", "name:hu": "Szeged" }, { region });
        expect(writesFor(result, "sr")).toEqual([]);
        expect(fillsTo(result, "sr")).toEqual([
          expect.objectContaining({ fromLanguage: "hu", text: "Szeged", key: "name:sr" }),
        ]);
      },
    );

    it("(g) gives an ordinary step-4 fill from the primary source", () => {
      const result = plan({ "name:ru": "Москва", "name:en": "Moscow" }, { region: "ru" });
      expect(result.source).toMatchObject({ language: "ru", sourceKind: "tag" });
      expect(fillsTo(result, "sr")).toEqual([
        {
          osmType: "N",
          osmId: -1,
          fromLanguage: "ru",
          toLanguage: "sr",
          text: "Москва",
          key: "name:sr",
        },
      ]);
      expect(writesFor(result, "sr")).toEqual([]);
      expect(fillFor(result, "fr")).toMatchObject({ fromLanguage: "ru", text: "Москва" });
    });

    it("(g) gives no step-4 fill without a primary source", () => {
      const feature = toFeature({ "name:en": "Moscow" });
      expect(planWithSource(feature, undefined)).toEqual({ fills: [], directWrites: [] });
    });

    it("(h) gives nothing for a whole-feature skip", () => {
      const result = plan({ name: "Бачка Топола / Topolya" }, { region: "hu;sr" });
      expect(result.source).toBeUndefined();
      expect(result).toMatchObject({ fills: [], directWrites: [] });
    });
  });

  describe("the region check (step 2)", () => {
    it("uses the feature's own default_language when it is a boundary=administrative", () => {
      const result = plan(
        { boundary: "administrative", default_language: "sr", name: "Beograd" },
        { region: "hu;sr" },
      );
      expect(writeSummary(result)).toEqual([
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
      expect(chainSpy).not.toHaveBeenCalled();
    });

    it("uses the chain value it is given, without calling core/boundary-index", () => {
      const cyrillic = plan({ name: "Нови Сад" }, { region: "hu;sr" });
      expect(writesFor(cyrillic, "sr").map(write => write.key)).toEqual([
        "name:sr-Cyrl",
        "name:sr",
      ]);
      const latin = plan({ name: "Beograd", "name:hu": "Beograd" }, { region: "hu;sr" });
      expect(writesFor(latin, "sr")).toEqual([]);
      expect(chainSpy).not.toHaveBeenCalled();
    });

    it("cleans the region and decides with the functions Tier 1 uses", () => {
      planWithSource(toFeature({ name: "Нови Сад" }), undefined, { region: "hu;sr" });
      expect(cleanSpy).toHaveBeenCalledWith("hu;sr");
      expect(bareNameSpy).toHaveBeenCalledWith("Нови Сад", cleanSpy.mock.results[0].value);
    });

    it("treats a blank own default_language as not set and uses the chain value", () => {
      const result = plan(
        { boundary: "administrative", default_language: "  ", name: "Beograd" },
        { region: "sr" },
      );
      expect(writeSummary(result)).toEqual([
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
    });

    it("trims and lower-cases the region's items like Tier 1", () => {
      const result = plan({ name: "Нови Сад" }, { region: "hu; SR" });
      expect(writesFor(result, "sr").map(write => write.value)).toEqual(["Нови Сад", "Novi Sad"]);
    });

    it("counts unsupported codes when deciding a region is multilingual", () => {
      const result = plan({ name: "Beograd" }, { region: "rue;sr" });
      expect(writesFor(result, "sr")).toEqual([]);
    });

    it("writes a Latin bare name only in a single-language region", () => {
      const single = plan({ name: "Beograd" }, { region: "sr" });
      expect(single.source).toMatchObject({ language: "sr", sourceKind: "regionBareName" });
      expect(writeSummary(single)).toEqual([
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
      expect(entriesFor(single, "sr")).toHaveLength(1);

      const multi = plan({ name: "Beograd" }, { region: "sr;hu" });
      expect(multi.source).toEqual({ language: "en", text: "Beograd", sourceKind: "detected" });
      expect(serbianEntries(multi)).toEqual([]);

      const tagged = plan({ name: "Beograd", "name:hu": "Beograd" }, { region: "sr;hu" });
      expect(tagged.source).toMatchObject({ language: "hu", sourceKind: "tag" });
      expect(writesFor(tagged, "sr")).toEqual([]);
      expect(fillsTo(tagged, "sr")).toEqual([
        expect.objectContaining({ fromLanguage: "hu", text: "Beograd", key: "name:sr" }),
      ]);
    });

    it("uses a real Serbian tag whatever the region's list", () => {
      const result = plan({ name: "Szeged", "name:sr": "Сегедин" }, { region: "hu;sr" });
      expect(writeSummary(result).filter(write => SERBIAN_KEYS.includes(write.key))).toEqual([
        { key: "name:sr-Cyrl", value: "Сегедин", guarded: true, countsFor: null },
        { key: "name:sr", value: "Segedin", guarded: false, countsFor: "sr" },
      ]);
    });
  });

  describe("writing the value (step 3)", () => {
    it("preserves an existing Cyrillic name:sr in name:sr-Cyrl before overwriting it", () => {
      const result = plan({ name: "Београд", "name:sr": "Београд" }, { region: "sr" });
      expect(writeSummary(result)).toEqual([
        { key: "name:sr-Cyrl", value: "Београд", guarded: true, countsFor: null },
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
    });

    it("normalizes the values it writes", () => {
      expect(writeSummary(plan({ name: "  Beograd  " }, { region: "sr" }))).toEqual([
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
      expect(writeSummary(plan({ "name:sr": "  Београд \t" }))).toEqual([
        { key: "name:sr-Cyrl", value: "Београд", guarded: true, countsFor: null },
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
    });

    it("writes only name:sr-Latn:x-translit under --prefixed", () => {
      const result = plan(
        { name: "Београд", "name:sr": "Београд" },
        { region: "sr", prefixed: true },
      );
      expect(writeSummary(result)).toEqual([
        { key: "name:sr-Latn:x-translit", value: "Beograd", guarded: true, countsFor: "sr" },
      ]);
    });
  });

  describe("nothing may be lost (step 3)", () => {
    it.each([
      ["different text", "Београд Град"],
      ["a blank value", "  "],
      ["a value differing only in letter case", "БЕОГРАД"],
    ])("produces no Serbian entry when name:sr-Cyrl holds %s", (_, backup) => {
      const result = plan({ "name:sr": "Београд", "name:sr-Cyrl": backup });
      expect(serbianEntries(result)).toEqual([]);
    });

    it("produces both entries when name:sr-Cyrl holds the same text", () => {
      const result = plan({ "name:sr": "Београд", "name:sr-Cyrl": " Београд " });
      expect(writeSummary(result)).toEqual([
        { key: "name:sr-Cyrl", value: "Београд", guarded: true, countsFor: null },
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
    });

    it("produces both entries with only name:sr, or only name:sr-Cyrl", () => {
      expect(writeSummary(plan({ "name:sr": "Београд" }))).toEqual([
        { key: "name:sr-Cyrl", value: "Београд", guarded: true, countsFor: null },
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
      expect(writeSummary(plan({ "name:sr-Cyrl": "Београд Град" }))).toEqual([
        { key: "name:sr-Cyrl", value: "Београд Град", guarded: true, countsFor: null },
        { key: "name:sr", value: "Beograd Grad", guarded: false, countsFor: "sr" },
      ]);
    });

    it("replaces a blank name:sr", () => {
      const result = plan({ "name:sr": " ", "name:sr-Cyrl": "Београд" });
      expect(writeSummary(result)).toEqual([
        { key: "name:sr-Cyrl", value: "Београд", guarded: true, countsFor: null },
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
    });

    it("replaces a name:sr in another script with no backup of it", () => {
      const result = plan({ "name:sr": "Βελιγράδι", "name:sr-Cyrl": "Београд" });
      expect(writeSummary(result)).toEqual([
        { key: "name:sr-Cyrl", value: "Београд", guarded: true, countsFor: null },
        { key: "name:sr", value: "Beograd", guarded: false, countsFor: "sr" },
      ]);
    });

    it("skips the check under --prefixed", () => {
      const result = plan(
        { "name:sr": "Београд", "name:sr-Cyrl": "Београд Град" },
        { prefixed: true },
      );
      expect(writeSummary(result)).toEqual([
        { key: "name:sr-Latn:x-translit", value: "Beograd", guarded: true, countsFor: "sr" },
      ]);
    });

    it("protects non-Serbian Cyrillic", () => {
      const tags = { "name:sr": "Яя", "name:sr-Cyrl": "Јаја" };
      expect(serbianEntries(plan(tags))).toEqual([]);
      expect(writeSummary(plan(tags, { prefixed: true }))).toEqual([
        { key: "name:sr-Latn:x-translit", value: "Jaja", guarded: true, countsFor: "sr" },
      ]);
    });

    it("protects a name:sr with any Cyrillic letter, even mixed with another script", () => {
      const tags = { "name:sr": "Београд Βελιγράδι", "name:sr-Cyrl": "Београд" };
      expect(serbianEntries(plan(tags))).toEqual([]);
    });

    it("produces no entry when there is no kept value at all", () => {
      const tags = { name: "Beograd", "name:sr": "Яя" };
      expect(() => plan(tags, { region: "sr" })).not.toThrow();
      expect(serbianEntries(plan(tags, { region: "sr" }))).toEqual([]);
      expect(writeSummary(plan(tags, { region: "sr", prefixed: true }))).toEqual([
        { key: "name:sr-Latn:x-translit", value: "Beograd", guarded: true, countsFor: "sr" },
      ]);
    });
  });

  describe("preserved values (step 1)", () => {
    it.each([
      ["Montréal", "Монреал"],
      ["ʻŌmaʻo", "Омао"],
    ])("never replaces a Latin spelling the library rejects (%s)", (latin, cyrillic) => {
      expect(validateLanguage("sr", latin)).toBe(false);
      for (const prefixed of [false, true]) {
        const result = plan({ "name:sr": latin, "name:sr-Cyrl": cyrillic }, { prefixed });
        expect(serbianEntries(result)).toEqual([]);
      }
    });

    it.each([
      [{ "name:sr": "Бачка Топола / Topolya" }],
      [{ "name:sr": "Sofiя", "name:sr-Cyrl": "Софија" }],
    ])("leaves mixed values untouched: %j", tags => {
      for (const prefixed of [false, true]) {
        expect(serbianEntries(plan(tags, { prefixed }))).toEqual([]);
      }
    });
  });

  describe("bilingual and mixed-script names", () => {
    it.each(["hu;sr", "sr"])("does not convert a bilingual name in region %s", region => {
      const result = plan({ name: "Бачка Топола / Topolya" }, { region });
      expect(result.source).toBeUndefined();
      expect(result).toMatchObject({ fills: [], directWrites: [] });
      expect(allValues(result).some(value => /[Ѐ-ӿ]/u.test(value))).toBe(false);
    });

    it.each([false, true])("gives nothing for a tag-only София (prefixed: %s)", prefixed => {
      const result = plan({ "name:sr-Cyrl": "София" }, { prefixed });
      expect(result.source).toBeUndefined();
      expect(result).toMatchObject({ fills: [], directWrites: [] });
    });

    it.each([
      [false, "name:sr"],
      [true, "name:sr-Latn:x-translit"],
    ])("fills a bare-name София from Tier 3's ru (prefixed: %s)", (prefixed, key) => {
      const result = plan({ name: "София" }, { region: "sr", prefixed });
      expect(result.source).toEqual({ language: "ru", text: "София", sourceKind: "detected" });
      expect(writesFor(result, "sr")).toEqual([]);
      expect(fillsTo(result, "sr")).toEqual([
        expect.objectContaining({ fromLanguage: "ru", text: "София", key }),
      ]);
      expect(allValues(result).some(value => value.includes("Sofiя"))).toBe(false);
    });
  });

  it("gives no Serbian entry when --target-langs leaves out sr", () => {
    const cases: [Record<string, string>, Context][] = [
      [{ name: "Београд", "name:sr": "Београд" }, { region: "sr" }],
      [{ name: "Beograd" }, { region: "sr" }],
      [{ "name:ru": "Москва" }, { region: "ru" }],
    ];
    for (const [tags, ctx] of cases) {
      for (const prefixed of [false, true]) {
        const result = plan(tags, { ...ctx, prefixed, targetLangs: ["fr", "de"] });
        expect(serbianEntries(result)).toEqual([]);
      }
    }
  });

  it("fills fr from a Cyrillic ru primary, not from sr's Latin conversion", () => {
    const tags = { "name:ru": "Москва", "name:sr": "Москва" };
    for (const targetLangs of [undefined, ["fr"]]) {
      const result = plan(tags, { region: "ru", targetLangs });
      expect(result.source).toMatchObject({ language: "ru" });
      expect(fillFor(result, "fr")).toMatchObject({ fromLanguage: "ru", text: "Москва" });
    }
  });

  it("takes the step-4 fill from the primary source, not from the per-script map", () => {
    const result = plan({ "name:ru": "Москва", "name:en": "Moscow" }, { region: "ru" });
    expect(fillsTo(result, "sr")).toEqual([
      expect.objectContaining({ fromLanguage: "ru", text: "Москва", key: "name:sr" }),
    ]);
    expect(fillFor(result, "fr")).toMatchObject({ fromLanguage: "ru" });
  });
});

describe("fixtures", () => {
  it("hu-sr-cyrillic: converts the Cyrillic name and fills everything else from sr", () => {
    const result = planFixture("hu-sr-cyrillic");
    expect(result.source).toEqual({
      language: "sr",
      text: "Đurđevo",
      sourceKind: "regionBareName",
    });
    expect(writeSummary(result)).toEqual([
      { key: "name:sr-Cyrl", value: "Ђурђево", guarded: true, countsFor: null },
      { key: "name:sr", value: "Đurđevo", guarded: false, countsFor: "sr" },
    ]);
    expect(fillsTo(result, "sr")).toEqual([]);
    const targets = SUPPORTED_LANGUAGES.filter(language => language !== "sr");
    expect(result.fills.map(fill => fill.toLanguage).sort()).toEqual([...targets].sort());
    for (const fill of result.fills) {
      expect(fill).toMatchObject({ fromLanguage: "sr", text: "Đurđevo" });
    }
  });

  it("hu-sr-cyrillic with --target-langs hu,de: no Serbian entry, hu and de filled from sr", () => {
    const result = planFixture("hu-sr-cyrillic", { targetLangs: ["hu", "de"] });
    expect(result.directWrites).toEqual([]);
    expect(result.fills.map(fill => [fill.toLanguage, fill.fromLanguage, fill.text])).toEqual([
      ["hu", "sr", "Đurđevo"],
      ["de", "sr", "Đurđevo"],
    ]);
  });

  it("hu-sr-cyrillic in a region without sr: no source and no entry", () => {
    const result = planFixture("hu-sr-cyrillic", { region: "hu" });
    expect(result.source).toBeUndefined();
    expect(result).toMatchObject({ fills: [], directWrites: [] });
  });

  it("hu-sr-latin: only the detected language's as-is copy, every fill from en", () => {
    const result = planFixture("hu-sr-latin");
    expect(writeSummary(result)).toEqual([
      { key: "name:en", value: "Szeged", guarded: true, countsFor: "en" },
    ]);
    expect(serbianEntries(result)).toEqual([]);
    for (const language of FIVE) expect(entriesFor(result, language)).toEqual([]);
    expect(result.fills.every(fill => fill.fromLanguage === "en")).toBe(true);
    expect(fillFor(result, "hu")).toMatchObject({ fromLanguage: "en", text: "Szeged" });
  });

  it("aoraki: the five get nothing; name:en gets only the as-is copy", () => {
    const result = planFixture("aoraki");
    for (const language of FIVE) expect(entriesFor(result, language)).toEqual([]);
    expect(entriesFor(result, "en")).toEqual([
      {
        osmType: "N",
        osmId: -5,
        key: "name:en",
        value: "Aoraki",
        guarded: true,
        countsFor: "en",
      },
    ]);
    expect(result.directWrites).toHaveLength(1);
  });

  it("russian-town: no Latin-script target is filled from a Latin tag", () => {
    const result = planFixture("russian-town");
    expect(result.source).toMatchObject({ language: "ru", text: "Ярославль" });
    const latinFills = result.fills.filter(
      fill => languages[fill.toLanguage as keyof typeof languages].script === "Latn",
    );
    expect(latinFills.map(fill => fill.toLanguage)).toEqual(
      expect.arrayContaining(["fr", "pl", "cs"]),
    );
    expect(latinFills.map(fill => fill.toLanguage)).not.toContain("en");
    expect(latinFills.map(fill => fill.toLanguage)).not.toContain("de");
    for (const fill of latinFills) {
      expect(fill).toMatchObject({ fromLanguage: "ru", text: "Ярославль" });
    }
  });

  it("hr-mixed: copy-back, backup and overwrite, in that order, none among the fills", () => {
    const result = planFixture("hr-mixed");
    expect(writeSummary(result)).toEqual([
      { key: "name:hr", value: "Gračac", guarded: true, countsFor: "hr" },
      { key: "name:sr-Cyrl", value: "Грачац", guarded: true, countsFor: null },
      { key: "name:sr", value: "Gračac", guarded: false, countsFor: "sr" },
    ]);
    const fillKeys = result.fills.map(fill => fill.key);
    for (const { key } of result.directWrites) expect(fillKeys).not.toContain(key);
  });
});

describe("per-script map (Section 3.5)", () => {
  it("lets the primary source win its own script over an earlier same-script tag", () => {
    const result = plan({ "name:ru": "Москва", "name:bg": "Москва Град" }, { region: "ru" });
    expect(fillFor(result, "uk")).toMatchObject({ fromLanguage: "ru", text: "Москва" });
    expect(fillFor(result, "mk")).toMatchObject({ fromLanguage: "ru" });
  });

  it("lets the earlier of two non-Latin tags in Tier 4 order win their script", () => {
    const result = plan(
      { "name:en": "Tehran", "name:ar": "طهران", "name:fa": "تهران" },
      { region: "en" },
    );
    expect(fillFor(result, "ur")).toMatchObject({ fromLanguage: "fa", text: "تهران" });
    expect(fillFor(result, "he")).toMatchObject({ fromLanguage: "en" });
  });

  it("fills Cyrillic targets from ru and Latin ones from an Arabic-script primary", () => {
    const result = plan({ "name:ar": "القاهرة", "name:ru": "Каир" }, { region: "ar" });
    expect(result.source).toMatchObject({ language: "ar" });
    for (const target of ["uk", "bg", "mk", "kk"]) {
      expect(fillFor(result, target)).toMatchObject({ fromLanguage: "ru", text: "Каир" });
    }
    for (const target of ["fr", "de", "fa", "ur"]) {
      expect(fillFor(result, target)).toMatchObject({ fromLanguage: "ar", text: "القاهرة" });
    }
  });

  it("leaves a marker-only language out of the map", () => {
    const result = plan(
      { "name:en": "Moscow", "name:bg:x-translit": "Москва", "name:ru": "Москва Град" },
      { region: "en" },
    );
    expect(entriesFor(result, "bg")).toEqual([]);
    expect(fillFor(result, "uk")).toMatchObject({ fromLanguage: "ru", text: "Москва Град" });
  });

  it("never adds sr to the map", () => {
    for (const serbian of ["Moskva", "Москва"]) {
      const result = plan({ "name:ar": "موسكو", "name:sr": serbian }, { region: "ar" });
      expect(result.fills.some(fill => fill.fromLanguage === "sr")).toBe(false);
      for (const target of ["hr", "bs", "fr"]) {
        expect(fillFor(result, target)).toMatchObject({ fromLanguage: "ar" });
      }
    }
  });

  it("fills a script with no present representative from the primary source", () => {
    const result = plan({ "name:en": "London" }, { region: "en" });
    for (const target of ["ru", "ja", "zh", "he", "th"]) {
      expect(fillFor(result, target)).toMatchObject({ fromLanguage: "en", text: "London" });
    }
  });
});

describe("detected source language", () => {
  const KRAKOW = { name: "Kraków" };

  it("is what detectLanguage gives for the test names", () => {
    expect(plan(KRAKOW).source).toEqual({
      language: "es",
      text: "Kraków",
      sourceKind: "detected",
    });
    expect(plan({ name: "Klaipėda" }).source).toMatchObject({
      language: "lt",
      sourceKind: "detected",
    });
    expect(plan({ name: "Đakovo" }).source).toMatchObject({
      language: "sr",
      sourceKind: "detected",
    });
  });

  it.each([false, true])("Latin-script: the five get nothing (prefixed: %s)", prefixed => {
    const result = plan(KRAKOW, { prefixed });
    for (const language of FIVE) expect(entriesFor(result, language)).toEqual([]);
  });

  it.each([
    [false, "name:es"],
    [true, "name:es:x-translit"],
  ])("Latin-script: es gets only its as-is copy (prefixed: %s)", (prefixed, key) => {
    const result = plan(KRAKOW, { prefixed });
    expect(fillsTo(result, "es")).toEqual([]);
    expect(writeSummary(result)).toEqual([
      { key, value: "Kraków", guarded: true, countsFor: "es" },
    ]);
    const others = SUPPORTED_LANGUAGES.filter(
      language => language !== "es" && !FIVE.includes(language),
    );
    expect(result.fills.map(fill => fill.toLanguage).sort()).toEqual([...others].sort());
    expect(result.fills.every(fill => fill.fromLanguage === "es")).toBe(true);
  });

  it("Latin-script: --target-langs gates the as-is copy like any target", () => {
    const result = plan(KRAKOW, { targetLangs: ["fr", "lt"] });
    expect(result.directWrites).toEqual([]);
    expect(result.fills.map(fill => [fill.toLanguage, fill.fromLanguage])).toEqual([["fr", "es"]]);
  });

  it.each([[{ "name:es": "Cracovia" }], [{ "name:es:x-translit": "Kraków" }]])(
    "Latin-script: no es entry when es is present (%j)",
    extra => {
      const result = plan({ ...KRAKOW, ...extra });
      expect(result.source).toMatchObject({ language: "es", sourceKind: "detected" });
      expect(entriesFor(result, "es")).toEqual([]);
    },
  );

  it("one of the five: no entry for it, no direct write at all", () => {
    const result = plan({ name: "Klaipėda" });
    for (const language of FIVE) expect(entriesFor(result, language)).toEqual([]);
    expect(result.directWrites).toEqual([]);
    expect(result.fills.every(fill => fill.fromLanguage === "lt")).toBe(true);
    expect(fillFor(result, "pl")).toBeDefined();
  });

  it.each([false, true])("detected sr: no sr entry of any kind (prefixed: %s)", prefixed => {
    const result = plan({ name: "Đakovo" }, { prefixed });
    for (const language of FIVE) expect(entriesFor(result, language)).toEqual([]);
    expect(result.directWrites).toEqual([]);
    expect(fillFor(result, "hr")).toMatchObject({ fromLanguage: "sr", text: "Đakovo" });
    expect(result.fills.every(fill => fill.fromLanguage === "sr")).toBe(true);
  });

  it("non-Latin-script: every other target is a fill from it, no as-is copy", () => {
    const result = plan({ name: "Москва" });
    expect(result.source).toEqual({ language: "ru", text: "Москва", sourceKind: "detected" });
    expect(result.directWrites).toEqual([]);
    expect(entriesFor(result, "ru")).toEqual([]);
    const others = SUPPORTED_LANGUAGES.filter(language => language !== "ru");
    expect(result.fills.map(fill => fill.toLanguage).sort()).toEqual([...others].sort());
    expect(result.fills.every(fill => fill.fromLanguage === "ru")).toBe(true);
  });
});

describe("country source language", () => {
  it.each([
    [false, "name:pl"],
    [true, "name:pl:x-translit"],
  ])("Latin-script outside the five: an as-is copy (prefixed: %s)", (prefixed, key) => {
    const result = plan({ name: "Brzeg" }, { country: "pl", prefixed });
    expect(result.source).toEqual({
      language: "pl",
      text: "Brzeg",
      sourceKind: "countryBareName",
    });
    expect(fillsTo(result, "pl")).toEqual([]);
    expect(writeSummary(result)).toEqual([{ key, value: "Brzeg", guarded: true, countsFor: "pl" }]);
    const others = SUPPORTED_LANGUAGES.filter(language => language !== "pl");
    expect(result.fills.map(fill => fill.toLanguage).sort()).toEqual([...others].sort());
    expect(result.fills.every(fill => fill.fromLanguage === "pl")).toBe(true);
  });

  it.each([
    [{}, { targetLangs: ["fr"] }],
    [{ "name:pl:x-translit": "Brzeg" }, {}],
  ])("no pl entry when gated or marked (%j %j)", (extra, ctx) => {
    const result = plan({ name: "Brzeg", ...extra }, { country: "pl", ...ctx });
    expect(result.source).toMatchObject({ language: "pl", sourceKind: "countryBareName" });
    expect(entriesFor(result, "pl")).toEqual([]);
  });

  it("one of the five: no entry for it; the other four filled from it", () => {
    const result = plan({ name: "Klaipėda" }, { country: "lt" });
    expect(result.source).toMatchObject({ language: "lt", sourceKind: "countryBareName" });
    expect(entriesFor(result, "lt")).toEqual([]);
    for (const language of ["az", "lv", "sq", "sr"]) {
      expect(fillsTo(result, language)).toEqual([
        expect.objectContaining({ fromLanguage: "lt", text: "Klaipėda" }),
      ]);
    }
  });

  it("non-Latin-script: no entry for it", () => {
    const result = plan({ name: "Москва" }, { country: "ru" });
    expect(result.source).toMatchObject({ language: "ru", sourceKind: "countryBareName" });
    expect(entriesFor(result, "ru")).toEqual([]);
    expect(result.directWrites).toEqual([]);
  });

  it("a tag source gets no as-is copy", () => {
    const result = plan({ name: "Brzeg", "name:pl": "Brzeg" }, { region: "pl" });
    expect(result.source).toMatchObject({ language: "pl", sourceKind: "tag" });
    expect(entriesFor(result, "pl")).toEqual([]);
  });

  it("sr from the country fallback: no step-4 entry; the rest filled from sr", () => {
    const result = plan({ name: "Београд" }, { country: "rs" });
    expect(bareNameSpy.mock.results.map(({ value }) => value)).toEqual([false]);
    expect(result.source).toEqual({
      language: "sr",
      text: "Beograd",
      sourceKind: "countryBareName",
    });
    expect(serbianEntries(result)).toEqual([]);
    expect(result.directWrites).toEqual([]);
    expect(result.fills.every(fill => fill.fromLanguage === "sr" && fill.text === "Beograd")).toBe(
      true,
    );
    expect(fillFor(result, "ru")).toBeDefined();
  });
});

describe("copy-back (Section 3.2)", () => {
  it("writes the normalized bare name to name:fr, untransliterated", () => {
    const result = plan({ name: "  Paris  " }, { region: "fr" });
    expect(result.source).toMatchObject({ language: "fr", sourceKind: "regionBareName" });
    expect(writeSummary(result)).toEqual([
      { key: "name:fr", value: "Paris", guarded: true, countsFor: "fr" },
    ]);
  });

  it("uses name:fr:x-translit under --prefixed", () => {
    const result = plan({ name: "Paris" }, { region: "fr", prefixed: true });
    expect(writeSummary(result)).toEqual([
      { key: "name:fr:x-translit", value: "Paris", guarded: true, countsFor: "fr" },
    ]);
  });

  it("is gated by --target-langs", () => {
    const result = plan({ name: "Paris" }, { region: "fr", targetLangs: ["de"] });
    expect(result.directWrites).toEqual([]);
  });

  it("is never made for a tag source", () => {
    const result = plan({ name: "Paris", "name:fr": "Paris" }, { region: "fr" });
    expect(result.source).toMatchObject({ sourceKind: "tag" });
    expect(result.directWrites).toEqual([]);
  });

  it("is never made for a regionBareName sr source", () => {
    const result = plan({ name: "Beograd" }, { region: "sr" });
    expect(result.source).toMatchObject({ language: "sr", sourceKind: "regionBareName" });
    expect(result.directWrites.filter(write => write.guarded)).toEqual([]);
    expect(writesFor(result, "sr")).toHaveLength(1);
  });

  it("is not repeated without --prefixed after a prefixed run", () => {
    const first = plan({ name: "Paris" }, { region: "fr", prefixed: true });
    const [copyBack] = first.directWrites;
    expect(copyBack.key).toBe("name:fr:x-translit");
    const second = plan({ name: "Paris", [copyBack.key]: copyBack.value }, { region: "fr" });
    expect(entriesFor(second, "fr")).toEqual([]);
  });
});

describe("keys and countsFor", () => {
  it("decides every key, Serbian's special keys included", () => {
    const tags = { "name:ru": "Москва" };
    const prefixed = plan(tags, { region: "ru", prefixed: true });
    expect(fillFor(prefixed, "ca")?.key).toBe("name:ca:x-translit");
    expect(fillFor(prefixed, "sr")?.key).toBe("name:sr-Latn:x-translit");
    const plain = plan(tags, { region: "ru" });
    expect(fillFor(plain, "ca")?.key).toBe("name:ca");
    expect(fillFor(plain, "sr")?.key).toBe("name:sr");
  });

  it("gives every direct write the right countsFor", () => {
    const writes = [
      ...planFixture("hr-mixed").directWrites,
      ...planFixture("hr-mixed", { prefixed: true }).directWrites,
      ...plan({ name: "Kraków" }).directWrites,
      ...plan({ name: "Brzeg" }, { country: "pl" }).directWrites,
      ...plan({ name: "Paris" }, { region: "fr", prefixed: true }).directWrites,
    ];
    expect(writes.map(({ key, countsFor }) => [key, countsFor])).toEqual([
      ["name:hr", "hr"],
      ["name:sr-Cyrl", null],
      ["name:sr", "sr"],
      ["name:hr:x-translit", "hr"],
      ["name:sr-Latn:x-translit", "sr"],
      ["name:es", "es"],
      ["name:pl", "pl"],
      ["name:fr:x-translit", "fr"],
    ]);
  });

  it("carries the feature's type and id on every entry", () => {
    const { feature } = loadFixture("hr-mixed");
    const result = planFeature(feature, { region: "hr" });
    for (const entry of [...result.fills, ...result.directWrites]) {
      expect(entry).toMatchObject({ osmType: feature.osmType, osmId: feature.osmId });
    }
  });
});
