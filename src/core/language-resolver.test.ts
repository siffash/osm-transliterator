import { detectLanguage, languages, validateLanguage } from "transliterate-any-to-any";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type FixtureName, loadFixture } from "../../test/fixtures";
import { findChainDefaultLanguage } from "./boundary-index";
import {
  cleanRegionLanguages,
  findRegionDefaultLanguage,
  resolveSourceLanguage,
  SUPPORTED_LANGUAGES,
  takesBareNameAsSerbian,
} from "./language-resolver";
import { findSerbianVariant } from "./name-variants";
import { normalizeText } from "./normalize";

vi.mock("transliterate-any-to-any", async importOriginal => {
  const actual = await importOriginal<typeof import("transliterate-any-to-any")>();
  return {
    ...actual,
    validateLanguage: vi.fn(actual.validateLanguage),
    detectLanguage: vi.fn(actual.detectLanguage),
  };
});

vi.mock("./name-variants", async importOriginal => {
  const actual = await importOriginal<typeof import("./name-variants")>();
  return { ...actual, findSerbianVariant: vi.fn(actual.findSerbianVariant) };
});

const validateSpy = vi.mocked(validateLanguage);
const detectSpy = vi.mocked(detectLanguage);
const serbianSpy = vi.mocked(findSerbianVariant);

beforeEach(() => {
  validateSpy.mockClear();
  detectSpy.mockClear();
  serbianSpy.mockClear();
});

type Location = { region?: string; country?: string };

const resolve = (tags: Record<string, string>, { region, country }: Location = {}) =>
  resolveSourceLanguage({ tags }, region, country);

const resolveFixture = (name: FixtureName, region?: string) => {
  const { feature, location } = loadFixture(name);
  return resolveSourceLanguage(
    feature,
    region ?? findChainDefaultLanguage(location.chain),
    location.countryCode,
  );
};

const serbianExtraCandidates = () => serbianSpy.mock.calls.map(([, extra]) => extra);

describe("SUPPORTED_LANGUAGES (the Tier 4 list)", () => {
  it("holds exactly the keys of the library's languages object, each once", () => {
    expect(new Set(SUPPORTED_LANGUAGES).size).toBe(SUPPORTED_LANGUAGES.length);
    expect([...SUPPORTED_LANGUAGES].sort()).toEqual(Object.keys(languages).sort());
  });

  it("is in the order of Section 3.2, shallowest orthographic depth first", () => {
    expect(SUPPORTED_LANGUAGES.join(",")).toBe(
      "fi,ka,tr,az,sr,hr,bs,mk,id,ms,sq,hy,es,it,cs,sk,lv,lt,et,ro,bg,kk,tg,hu,pl,sl,vi,ko,hi,mt,ca,pt,de,nl,uk,ru,el,sv,no,lb,is,bn,da,fr,en,th,ur,fa,ar,he,zh,ja",
    );
  });
});

describe("fixtures", () => {
  it.each([
    ["aoraki", { language: "en", text: "Aoraki" }],
    ["copies", { language: "en", text: "Brzeg" }],
    ["en-accented-only", { language: "fr", text: "Joseph-Léonide Perron Lane" }],
    ["fr-fr-and-fr-ca", { language: "fr", text: "Parc de la Fontaine" }],
    ["hr-mixed", { language: "hr", text: "Gračac" }],
    ["hu-sr-cyrillic", { language: "sr", text: "Đurđevo" }],
    ["hu-sr-latin", { language: "en", text: "Szeged" }],
    ["montreal", { language: "fr", text: "Montréal" }],
    ["russian-town", { language: "ru", text: "Ярославль" }],
    ["sr-bare-cyrillic", { language: "bg", text: "Трън" }],
    ["sr-cyrl-and-latn", { language: "bs", text: "Teočak-Krstac" }],
    ["sr-cyrl-only", { language: "sr", text: "Spomenik Vukadinu J. Ćamarčiću" }],
    ["zh-mistagged-latin", { language: "zh", text: "吉祥路" }],
  ] as const)("resolves %s", (name, expected) => {
    expect(resolveFixture(name)).toEqual(expected);
  });

  it("falls through to Tier 3 for sr-cyrl-and-latn without its location: name matches bs, hr and sr in Tier 2", () => {
    const { feature } = loadFixture("sr-cyrl-and-latn");
    const result = resolveSourceLanguage(feature, undefined, undefined);
    expect(result).toEqual({ language: "sr", text: "Teočak-Krstac" });
  });
});

describe("region clean-up", () => {
  it("splits, trims, lower-cases and strips suffixes, dropping blank items", () => {
    expect(cleanRegionLanguages(" FR ;en")).toEqual({
      codes: ["fr", "en"],
      primary: "fr",
      singleLanguage: false,
    });
    expect(cleanRegionLanguages("sr-Cyrl;sr_Latn")).toEqual({
      codes: ["sr", "sr"],
      primary: "sr",
      singleLanguage: true,
    });
    expect(cleanRegionLanguages("fr;").singleLanguage).toBe(true);
  });

  it("takes the first supported item as L, and counts unsupported codes as languages", () => {
    expect(cleanRegionLanguages("mi;en")).toMatchObject({ primary: "en", singleLanguage: false });
    expect(cleanRegionLanguages("xx;yy")).toMatchObject({ primary: undefined });
    expect(cleanRegionLanguages("gsw")).toMatchObject({ primary: undefined, singleLanguage: true });
  });

  it("uses the feature's own value only for a boundary=administrative with a non-blank one", () => {
    const own = (tags: Record<string, string>) => ({
      tags: { boundary: "administrative", ...tags },
    });
    expect(findRegionDefaultLanguage(own({ default_language: "fr" }), "de")).toBe("fr");
    expect(findRegionDefaultLanguage(own({ default_language: "  " }), "de")).toBe("de");
    expect(findRegionDefaultLanguage({ tags: { default_language: "fr" } }, "de")).toBe("de");
    expect(findRegionDefaultLanguage({ tags: {} }, " ")).toBeUndefined();
  });

  it("takes the bare name as Serbian only with sr listed and a single language or Cyrillic name", () => {
    expect(takesBareNameAsSerbian("Novi Sad", cleanRegionLanguages("sr-Cyrl"))).toBe(true);
    expect(takesBareNameAsSerbian("Novi Sad", cleanRegionLanguages("hu;sr"))).toBe(false);
    expect(takesBareNameAsSerbian("Нови Сад", cleanRegionLanguages("hu;sr"))).toBe(true);
    expect(takesBareNameAsSerbian("Нови Сад", cleanRegionLanguages("hu"))).toBe(false);
    expect(takesBareNameAsSerbian(undefined, cleanRegionLanguages("sr"))).toBe(false);
    expect(takesBareNameAsSerbian("Нови Сад", undefined)).toBe(false);
  });
});

describe("Tier 1: region", () => {
  it("succeeds via name:<L>", () => {
    expect(resolve({ name: "Krakau", "name:pl": "Kraków" }, { region: "pl" })).toEqual({
      language: "pl",
      text: "Kraków",
    });
  });

  it("succeeds via the bare name in a single-language region", () => {
    expect(resolve({ name: "Brzeg" }, { region: "pl" })).toEqual({
      language: "pl",
      text: "Brzeg",
    });
  });

  it("does not try the bare name in a multilingual region; Tier 3 places it (fixture aoraki)", () => {
    expect(resolveFixture("aoraki")).toEqual({
      language: "en",
      text: "Aoraki",
    });
    expect(validateSpy).not.toHaveBeenCalledWith("en", "Aoraki");
    expect(detectSpy).toHaveBeenCalledWith("Aoraki");
  });

  it("still uses L's tag in a multilingual region (fixture aoraki with name:en)", () => {
    const { feature, location } = loadFixture("aoraki");
    const tagged = { tags: { ...feature.tags, "name:en": "Aoraki" } };
    expect(
      resolveSourceLanguage(tagged, findChainDefaultLanguage(location.chain), undefined),
    ).toEqual({ language: "en", text: "Aoraki" });
    expect(detectSpy).not.toHaveBeenCalled();
  });

  it("counts sr-Cyrl;sr-Latn as single-language", () => {
    expect(resolve({ name: "Novi Sad" }, { region: "sr-Cyrl;sr-Latn" })).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
  });

  it("counts fr; as single-language", () => {
    expect(resolve({ name: "Montréal" }, { region: "fr;" })).toEqual({
      language: "fr",
      text: "Montréal",
    });
  });

  it("falls through to Tier 2 when the region's language is outside the 52 and there is no country", () => {
    expect(resolve({ name: "Zürich", "name:de": "Zürich" }, { region: "gsw" })).toEqual({
      language: "de",
      text: "Zürich",
    });
  });

  it("falls through to Tier 2 when L is supported but nothing validates, ignoring the country", () => {
    expect(resolve({ name: "Brzeg", "name:de": "Brzeg" }, { region: "ru", country: "pl" })).toEqual(
      { language: "de", text: "Brzeg" },
    );
  });

  it("falls through to Tier 2 with no default_language anywhere and no country code", () => {
    expect(resolve({ name: "Paris", "name:fr": "Paris" })).toEqual({
      language: "fr",
      text: "Paris",
    });
  });

  it("uses a boundary's own default_language directly, never the chain value", () => {
    const tags = { boundary: "administrative", default_language: "fr", name: "Montréal" };
    expect(resolve(tags, { region: "pl" })).toEqual({
      language: "fr",
      text: "Montréal",
    });
  });

  it("reduces the feature's own suffixed default_language", () => {
    const tags = { boundary: "administrative", default_language: "sr-Cyrl", name: "Novi Sad" };
    expect(resolve(tags)).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
  });

  it("treats a blank own default_language as not set", () => {
    const tags = { boundary: "administrative", default_language: "  ", name: "Montréal" };
    expect(resolve(tags, { region: "fr" })).toEqual({
      language: "fr",
      text: "Montréal",
    });
  });

  it("strips a suffix from a chain value and keeps it single-language", () => {
    expect(resolve({ name: "Novi Sad" }, { region: "sr-Cyrl" })).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
  });

  it("does not try the bare name or later items in sr-Cyrl;en", () => {
    const result = resolve(
      { name: "Novi Sad", "name:en": "Novi Sad City" },
      { region: "sr-Cyrl;en" },
    );
    expect(result).toEqual({ language: "en", text: "Novi Sad" });
    expect(serbianExtraCandidates()).not.toContain("Novi Sad");
  });

  it("takes L from the first supported item of xx;en", () => {
    expect(resolve({ name: "Aoraki", "name:en": "Mount Cook" }, { region: "xx;en" })).toEqual({
      language: "en",
      text: "Mount Cook",
    });
  });

  it("trims and lower-cases items", () => {
    expect(resolve({ name: "Brussel", "name:fr": "Bruxelles" }, { region: " FR ;en" })).toEqual({
      language: "fr",
      text: "Bruxelles",
    });
  });

  it("works without a name", () => {
    expect(resolve({ "name:fr": "Paris" }, { region: "fr" })).toEqual({
      language: "fr",
      text: "Paris",
    });
    expect(resolve({ "name:de": "Paris" }, { region: "fr" })).toEqual({
      language: "de",
      text: "Paris",
    });
    expect(detectSpy).not.toHaveBeenCalled();
  });

  it("a blank name behaves exactly like no name", () => {
    for (const region of ["fr", "pl", "sr", undefined]) {
      const tags = { "name:de": "Paris", "name:sr": "Нови Сад" };
      expect(resolve({ name: "   ", ...tags }, { region })).toEqual(resolve(tags, { region }));
    }
    expect(resolve({ name: " ", "name:fr": "Paris" }, { region: "fr" })).toEqual({
      language: "fr",
      text: "Paris",
    });
  });
});

describe("Tier 1: Serbian", () => {
  it("passes a Cyrillic bare name to findSerbianVariant when L is sr", () => {
    expect(resolve({ name: "Зрењанин" }, { region: "sr" })).toEqual({
      language: "sr",
      text: "Zrenjanin",
    });
    expect(serbianSpy).toHaveBeenCalledWith(expect.anything(), "Зрењанин");
  });

  it("finds a Cyrillic name:sr without a name in a single-language sr region, with no extra candidate", () => {
    expect(resolve({ "name:sr": "Нови Сад" }, { region: "sr" })).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
    expect(serbianExtraCandidates()).toEqual([undefined]);
  });

  it("finds a Cyrillic name:sr without a name in a multilingual region, with no extra candidate", () => {
    expect(resolve({ "name:sr": "Нови Сад" }, { region: "sr;hu" })).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
    expect(serbianExtraCandidates()).toEqual([undefined]);
  });

  it("finds a Cyrillic name:sr in a multilingual region without passing the Latin name", () => {
    expect(resolve({ name: "Novi Sad", "name:sr": "Нови Сад" }, { region: "sr;hu" })).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
    expect(serbianExtraCandidates()).toEqual([undefined]);
  });

  it("does not make attempt (c) without a name", () => {
    expect(resolve({ "name:sr": "Нови Сад" }, { region: "hu;sr" })).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
    expect(serbianExtraCandidates()).toEqual([undefined]);
  });

  it("resolves fixture hu-sr-cyrillic through attempt (c)", () => {
    expect(resolveFixture("hu-sr-cyrillic")).toEqual({
      language: "sr",
      text: "Đurđevo",
    });
    expect(resolveFixture("hu-sr-cyrillic", "hu")).toBeUndefined();
  });

  describe("the all-Cyrillic sr exception", () => {
    it.each(["sr;hu", "hu;sr", "sr-Cyrl;en"])("takes a Cyrillic name as Serbian in %s", region => {
      expect(resolve({ name: "Нови Сад" }, { region })).toEqual({
        language: "sr",
        text: "Novi Sad",
      });
      expect(resolve({ name: "Зрењанин" }, { region })).toEqual({
        language: "sr",
        text: "Zrenjanin",
      });
    });

    it("tries L's own tags first", () => {
      const tags = { name: "Нови Сад", "name:hu": "Újvidék" };
      expect(resolve(tags, { region: "hu;sr" })).toEqual({
        language: "hu",
        text: "Újvidék",
      });
      expect(resolve(tags, { region: "sr;hu" })).toEqual({
        language: "sr",
        text: "Novi Sad",
      });
    });

    it.each(["sr;hu", "hu;sr"])("needs a valid conversion (%s)", region => {
      expect(resolve({ name: "София" }, { region })).toEqual({
        language: "ru",
        text: "София",
      });
    });

    it.each(["sr;hu", "hu;sr", "sr"])("needs a fully Cyrillic name (%s)", region => {
      expect(resolve({ name: "Бачка Топола / Topolya" }, { region })).toBeUndefined();
    });

    it("never takes a Latin name (fixture hu-sr-latin)", () => {
      expect(resolveFixture("hu-sr-latin")).toEqual({
        language: "en",
        text: "Szeged",
      });
    });
  });
});

describe("Tier 1: country fallback", () => {
  it("takes the bare name with no default_language anywhere", () => {
    expect(resolve({ name: "Brzeg", "name:cs": "Brzeg" }, { country: "pl" })).toEqual({
      language: "pl",
      text: "Brzeg",
    });
  });

  it("uses a name:<L> tag", () => {
    expect(resolve({ name: "Brzeg", "name:pl": "Brzeg Opolski" }, { country: "pl" })).toEqual({
      language: "pl",
      text: "Brzeg Opolski",
    });
  });

  it("falls through to Tier 2 for a code with no table entry", () => {
    expect(resolve({ name: "Brzeg", "name:cs": "Brzeg" }, { country: "be" })).toEqual({
      language: "cs",
      text: "Brzeg",
    });
  });

  describe.each(["xx", "xx;yy"])(
    "under a region whose languages are all unsupported (%s)",
    region => {
      it("uses a name:<L> tag", () => {
        expect(resolve({ name: "Brieg", "name:pl": "Brzeg" }, { region, country: "pl" })).toEqual({
          language: "pl",
          text: "Brzeg",
        });
      });

      it("does not take the bare name", () => {
        expect(resolve({ name: "Brzeg" }, { region, country: "pl" })).toEqual({
          language: "en",
          text: "Brzeg",
        });
      });

      it("calls findSerbianVariant without the extra candidate", () => {
        expect(resolve({ name: "Нови Сад" }, { region, country: "rs" })).toEqual({
          language: "ru",
          text: "Нови Сад",
        });
        expect(serbianSpy).toHaveBeenCalled();
        expect(serbianExtraCandidates().every(extra => extra === undefined)).toBe(true);
      });

      it("resolves sr from a Cyrillic name:sr tag", () => {
        const tags = { name: "Нови Сад", "name:sr": "Нови Сад" };
        expect(resolve(tags, { region, country: "rs" })).toEqual({
          language: "sr",
          text: "Novi Sad",
        });
      });
    },
  );

  it("finds a Cyrillic name:sr for country rs without a name, with no extra candidate", () => {
    expect(resolve({ "name:sr": "Нови Сад" }, { country: "rs" })).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
    expect(serbianExtraCandidates()).toEqual([undefined]);
  });

  it("passes a Cyrillic bare name to findSerbianVariant for country rs", () => {
    expect(resolve({ name: "Нови Сад" }, { country: "rs" })).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
    expect(serbianSpy).toHaveBeenCalledWith(expect.anything(), "Нови Сад");
  });
});

describe("Tier 2: name-tag match", () => {
  it("finds a single match", () => {
    expect(resolve({ name: "Paris", "name:fr": "Paris", "name:de": "Parisch" })).toEqual({
      language: "fr",
      text: "Paris",
    });
  });

  it("finds nothing with several matches", () => {
    expect(resolve({ name: "Paris", "name:fr": "Paris", "name:de": "Paris" })).toEqual({
      language: "en",
      text: "Paris",
    });
  });

  it("finds nothing with several matches (fixture copies)", () => {
    expect(resolveFixture("copies")).toEqual({
      language: "en",
      text: "Brzeg",
    });
  });

  it("counts each base code once, whatever its suffixes", () => {
    expect(resolve({ name: "Paris", "name:fr": "Paris", "name:fr-CA": "Paris" })).toEqual({
      language: "fr",
      text: "Paris",
    });
    const serbian = { name: "Нови Сад", "name:sr": "Нови Сад", "name:sr-Cyrl": "Нови Сад" };
    expect(resolve(serbian)).toEqual({ language: "sr", text: "Novi Sad" });
  });

  it("ignores codes outside the 52 and keys with a further colon", () => {
    const tags = {
      name: "Paris",
      "name:fr": "Paris",
      "name:gsw": "Paris",
      "name:de:x-translit": "Paris",
    };
    expect(resolve(tags)).toEqual({ language: "fr", text: "Paris" });
  });

  it("compares the base code case-insensitively", () => {
    expect(resolve({ name: "London", "name:EN": "London" })).toEqual({
      language: "en",
      text: "London",
    });
  });

  it("matches a Cyrillic name against a Cyrillic-only name:sr", () => {
    expect(resolve({ name: "Нови Сад", "name:sr": "Нови Сад" })).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
  });

  describe("a correct Latin tag keeps the source Serbian", () => {
    const cyrillic = { name: "Нови Сад", "name:sr-Cyrl": "Нови Сад" };
    const both = { ...cyrillic, "name:sr-Latn": "Novi Sad" };
    const expected = { language: "sr", text: "Novi Sad" };

    it.each([undefined, "hu"])("with region %s", region => {
      expect(resolve(cyrillic, { region })).toEqual(expected);
      expect(resolve(both, { region })).toEqual(expected);
      expect(findSerbianVariant).toHaveBeenCalled();
    });

    it("is reached only after attempt (c) in hu;sr", () => {
      expect(resolve(cyrillic, { region: "hu;sr" })).toEqual(expected);
      expect(serbianExtraCandidates()).toEqual(["Нови Сад"]);
      serbianSpy.mockClear();
      expect(resolve(both, { region: "hu;sr" })).toEqual(expected);
      expect(serbianSpy).not.toHaveBeenCalled();
    });

    it("uses the Latin tag's value as the text", () => {
      expect(resolve({ ...cyrillic, "name:sr-Latn": "Neoplanta" })).toEqual({
        ...expected,
        text: "Neoplanta",
      });
    });

    it("matches a Latin name through the Latin spelling", () => {
      expect(resolve({ ...both, name: "Novi Sad" })).toEqual(expected);
    });

    it("never compares a converted value", () => {
      expect(resolve({ ...cyrillic, name: "Novi Sad" })).toEqual({
        language: "en",
        text: "Novi Sad",
      });
    });
  });
});

describe("Tier 3: the letters of name", () => {
  it("uses the detected language with the bare name, never reaching Tier 4", () => {
    expect(resolve({ name: "Москва", "name:en": "Moscow" })).toEqual({
      language: "ru",
      text: "Москва",
    });
  });

  it.each(["123", "Иван Ivan"])("finds nothing for %s, and Tier 4 takes over", name => {
    expect(resolve({ name })).toBeUndefined();
    expect(resolve({ name, "name:de": "Moskau" })).toEqual({
      language: "de",
      text: "Moskau",
    });
  });

  it("catches a throw", () => {
    resolve({ name: "Иван Ivan" });
    expect(detectSpy).toHaveBeenCalled();
    expect(detectSpy.mock.results.some(result => result.type === "throw")).toBe(true);
  });
});

describe("Tier 4: ordered fallback", () => {
  it("picks the first language in list order that validates", () => {
    const tags = { "name:de": "Moskau", "name:tr": "Moskova", "name:fi": "Москва" };
    expect(resolve(tags)).toEqual({ language: "tr", text: "Moskova" });
  });

  it("selects sr from a Cyrillic-only name:sr via findSerbianVariant", () => {
    expect(resolve({ "name:sr": "Нови Сад", "name:ru": "Novi Sad" })).toEqual({
      language: "sr",
      text: "Novi Sad",
    });
    expect(serbianSpy).toHaveBeenCalled();
  });

  it("returns nothing when nothing validates anywhere and Tier 5 places no tag value", () => {
    expect(validateLanguage("ru", "Иван Ivan")).toBe(false);
    expect(resolve({ name: "123", "name:ru": "Иван Ivan" }, { country: "xx" })).toBeUndefined();
  });
});

describe("Tier 5: the letters of a rejected tag", () => {
  const PERRON_LANE = "Joseph-Léonide Perron Lane";

  it("guesses from a name:en that its own language rejects (fixture en-accented-only)", () => {
    const { feature } = loadFixture("en-accented-only");
    expect(feature.tags["name:en"]).toBe(PERRON_LANE);
    expect(validateLanguage("en", PERRON_LANE)).toBe(false);
    expect(resolveFixture("en-accented-only")).toEqual({
      language: "fr",
      text: PERRON_LANE,
    });
  });

  it("takes over when Tier 3 can't place the name", () => {
    const tags = { name: "ᐆᒉᐳᑯᒨ Oujé-Bougoumou", "name:en": "Oujé-Bougoumou" };
    expect(resolve(tags, { region: "fr" })).toEqual({
      language: "fr",
      text: "Oujé-Bougoumou",
    });
  });

  it("can place the value in another language than the tag's own", () => {
    expect(resolve({ "name:ru": "Moscow" })).toEqual({
      language: "en",
      text: "Moscow",
    });
  });

  it("tries the codes in Tier 4 order", () => {
    expect(resolve({ "name:ru": "Moscow", "name:de": "Москва" })).toEqual({
      language: "ru",
      text: "Москва",
    });
  });

  it("tries a code's values in plain character-code order of the key, going on after one it can't place", () => {
    const tags = { "name:en-CA": "Oujé-Bougoumou", "name:en": "ᐆᒉᐳᑯᒨ Oujé-Bougoumou" };
    const reversed = Object.fromEntries(Object.entries(tags).reverse());
    for (const variant of [tags, reversed]) {
      detectSpy.mockClear();
      expect(resolve(variant)).toEqual({
        language: "fr",
        text: "Oujé-Bougoumou",
      });
      expect(detectSpy.mock.calls.map(([text]) => text)).toEqual([
        "ᐆᒉᐳᑯᒨ Oujé-Bougoumou",
        "Oujé-Bougoumou",
      ]);
    }
  });

  it("catches a throw from detectLanguage", () => {
    expect(resolve({ "name:en": "Иван Ivan" })).toBeUndefined();
    expect(detectSpy.mock.results.some(result => result.type === "throw")).toBe(true);
  });

  it("never looks at tags outside the 52, or at a marker", () => {
    const tags = {
      "name:iu": "ᐆᒉᐳᑯᒨ",
      "name:signed": "no",
      "name:left": "Boulevard de Rome",
      "name:etymology": "Saint Roch",
      "name:fr:x-translit": "Rue Saint-Roch",
    };
    expect(resolve(tags)).toBeUndefined();
    expect(detectSpy).not.toHaveBeenCalled();
  });

  it("runs only when Tier 4 finds nothing", () => {
    expect(resolve({ "name:en": PERRON_LANE, "name:de": "Perron-Weg" })).toEqual({
      language: "de",
      text: "Perron-Weg",
    });
    expect(detectSpy).not.toHaveBeenCalled();
  });

  it("takes a tag-only Cyrillic name:sr-Cyrl with no valid Serbian conversion as a guessed ru", () => {
    for (const region of [undefined, "sr"]) {
      expect(resolve({ "name:sr-Cyrl": "София" }, { region })).toEqual({
        language: "ru",
        text: "София",
      });
    }
  });

  it("normalizes the values before placing them", () => {
    expect(resolve({ "name:en": "  Joseph-Léonide Perron Lane " })).toEqual({
      language: "fr",
      text: PERRON_LANE,
    });
    const texts = detectSpy.mock.calls.map(([text]) => text);
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(text).toBe(normalizeText(text as string));
  });
});

describe("normalization", () => {
  const decomposedMontreal = "Montre\u0301al";
  const decomposedKrakow = "Krako\u0301w";

  it("uses really decomposed inputs", () => {
    expect(decomposedMontreal).not.toBe(decomposedMontreal.normalize("NFC"));
    expect(decomposedKrakow).not.toBe(decomposedKrakow.normalize("NFC"));
  });

  const expectCheckedTextsNormalized = () => {
    const texts = [
      ...validateSpy.mock.calls.map(([, text]) => text),
      ...detectSpy.mock.calls.map(([text]) => text),
    ].flatMap(text => (Array.isArray(text) ? text : [text]));
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(text).toBe(normalizeText(text));
  };

  it("returns NFC-normalized, trimmed text", () => {
    expect(resolve({ name: `  ${decomposedMontreal}  ` }, { region: "fr" })).toEqual({
      language: "fr",
      text: "Montréal",
    });
    expectCheckedTextsNormalized();
  });

  it("normalizes the bare name before checking it", () => {
    const composed = resolve({ name: "Montréal" }, { region: "pl" });
    expect(composed?.language).not.toBe("pl");
    expect(resolve({ name: decomposedMontreal }, { region: "pl" })).toEqual(composed);
    expectCheckedTextsNormalized();
  });

  it.each([
    ["Tier 1 (a)", { name: "Krakau", "name:pl": decomposedKrakow }, { region: "pl" }],
    ["Tier 2", { name: decomposedKrakow, "name:pl": decomposedKrakow }, {}],
    ["Tier 4", { "name:pl": decomposedKrakow }, {}],
  ])("normalizes a decomposed name:pl tag (%s)", (_, tags, location) => {
    expect(resolve(tags, location)).toEqual({
      language: "pl",
      text: "Kraków",
    });
    expectCheckedTextsNormalized();
  });
});
