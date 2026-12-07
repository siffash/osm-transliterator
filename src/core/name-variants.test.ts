import SerbianTransliteration from "@baxvis/serbian-transliteration";
import { validateLanguage } from "transliterate-any-to-any";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadFixture } from "../../test/fixtures";
import {
  findSerbianVariant,
  hasCyrillicLetter,
  hasLatinLetter,
  isCyrillicScript,
  resolveLanguageVariant,
} from "./name-variants";
import { normalizeText } from "./normalize";

vi.mock("transliterate-any-to-any", async importOriginal => {
  const actual = await importOriginal<typeof import("transliterate-any-to-any")>();
  return { ...actual, validateLanguage: vi.fn(actual.validateLanguage) };
});

const { validateLanguage: realValidateLanguage } = await vi.importActual<
  typeof import("transliterate-any-to-any")
>("transliterate-any-to-any");

const validateSpy = vi.mocked(validateLanguage);

beforeEach(() => {
  validateSpy.mockClear();
});

const feature = (tags: Record<string, string>) => ({ tags });

const reversed = (tags: Record<string, string>) =>
  Object.fromEntries(Object.entries(tags).reverse());

const expectValidatedTextsNormalized = () => {
  const texts = validateSpy.mock.calls.flatMap(([, text]) => (Array.isArray(text) ? text : [text]));
  expect(texts.length).toBeGreaterThan(0);
  for (const text of texts) expect(text).toBe(normalizeText(text));
};

const expectAllValid = (language: Parameters<typeof realValidateLanguage>[0], values: string[]) => {
  for (const value of values) expect(realValidateLanguage(language, value)).toBe(true);
};

const find = (...args: Parameters<typeof findSerbianVariant>) => {
  const result = findSerbianVariant(...args);
  if (result) {
    expect(realValidateLanguage("sr", result.latin)).toBe(true);
    expect(result.latin).toBe(normalizeText(result.latin));
  }
  return result;
};

describe("resolveLanguageVariant", () => {
  it("returns nothing without any name:<code>* tag", () => {
    expect(resolveLanguageVariant(feature({ name: "Paris", "name:de": "Paris" }), "fr")).toBe(
      undefined,
    );
  });

  it("returns the value of a single valid candidate", () => {
    expect(resolveLanguageVariant(feature({ "name:fr-CA": "Montréal" }), "fr")).toBe("Montréal");
  });

  it("keeps only the sr candidate that passes validateLanguage (fixtures sr-cyrl-and-latn, sr-bare-cyrillic)", () => {
    expect(resolveLanguageVariant(loadFixture("sr-cyrl-and-latn").feature, "sr")).toBe(
      "Teočak-Krstac",
    );
    expect(resolveLanguageVariant(loadFixture("sr-bare-cyrillic").feature, "sr")).toBe("Trn");
  });

  it("returns nothing when every candidate fails validation (fixtures sr-cyrl-and-latn without name:sr-Latn, sr-cyrl-only)", () => {
    const { feature: cyrillicOnly } = loadFixture("sr-cyrl-and-latn");
    delete cyrillicOnly.tags["name:sr-Latn"];
    expect(resolveLanguageVariant(cyrillicOnly, "sr")).toBe(undefined);
    expect(resolveLanguageVariant(loadFixture("sr-cyrl-only").feature, "sr")).toBe(undefined);
  });

  it("prefers the regional variant that matches name (fixture fr-fr-and-fr-ca)", () => {
    const { feature: parc } = loadFixture("fr-fr-and-fr-ca");
    expectAllValid("fr", [parc.tags["name:fr-CA"], parc.tags["name:fr-FR"]]);
    expect(resolveLanguageVariant(parc, "fr")).toBe("Parc de la Fontaine");
    expect(resolveLanguageVariant(feature(reversed(parc.tags)), "fr")).toBe("Parc de la Fontaine");
  });

  it("falls back to plain character-code order of the full key when none matches name, whatever the order of the tags (fixture fr-fr-and-fr-ca)", () => {
    const { tags } = loadFixture("fr-fr-and-fr-ca").feature;
    delete tags.name;
    for (const variant of [tags, reversed(tags), { ...tags, name: "Parc Lafontaine" }]) {
      expect(resolveLanguageVariant(feature(variant), "fr")).toBe("Parc La Fontaine");
    }
  });

  it("always prefers a bare key in the tie-break", () => {
    expectAllValid("fr", ["Ville-Marie", "Montréal"]);
    const f = feature({
      name: "Montréal",
      "name:fr": "Ville-Marie",
      "name:fr-CA": "Montréal",
      "name:fr-BE": "Montréal",
    });
    expect(resolveLanguageVariant(f, "fr")).toBe("Ville-Marie");
  });

  it("groups an underscore suffix like a hyphen", () => {
    expect(resolveLanguageVariant(feature({ "name:sr_Cyrl": "Нови Сад" }), "sr")).toBe(undefined);
    expect(resolveLanguageVariant(feature({ "name:sr_Latn": "Novi Sad" }), "sr")).toBe("Novi Sad");
    const f = feature({ "name:sr_Cyrl": "Нови Сад", "name:sr-Latn": "Novi Sad" });
    expect(resolveLanguageVariant(f, "sr")).toBe("Novi Sad");
    expectAllValid("fr", ["Montréal", "Mont-Réal"]);
    const mixed = feature({
      name: "Montreal",
      "name:fr_CA": "Montréal",
      "name:fr-FR": "Mont-Réal",
    });
    expect(resolveLanguageVariant(mixed, "fr")).toBe("Mont-Réal");
    const matching = feature({
      name: "Montréal",
      "name:fr_CA": "Montréal",
      "name:fr-FR": "Mont-Réal",
    });
    expect(resolveLanguageVariant(matching, "fr")).toBe("Montréal");
  });

  it("never collects name:ca:x-translit", () => {
    expectAllValid("ca", ["Mont-real"]);
    expect(resolveLanguageVariant(feature({ "name:ca:x-translit": "Mont-real" }), "ca")).toBe(
      undefined,
    );
  });

  it("never collects name:sr-Latn:x-translit", () => {
    expectAllValid("sr", ["Novi Sad"]);
    expect(resolveLanguageVariant(feature({ "name:sr-Latn:x-translit": "Novi Sad" }), "sr")).toBe(
      undefined,
    );
  });

  it("never collects a key with a colon after the language part", () => {
    expectAllValid("fr", ["Montréal"]);
    expect(resolveLanguageVariant(feature({ "name:fr-CA:foo": "Montréal" }), "fr")).toBe(undefined);
  });

  it("never collects a blank value", () => {
    expect(resolveLanguageVariant(feature({ "name:fr": "" }), "fr")).toBe(undefined);
    expect(resolveLanguageVariant(feature({ "name:fr": " \t " }), "fr")).toBe(undefined);
    expect(validateSpy).not.toHaveBeenCalled();
  });

  it("matches the code case-insensitively", () => {
    expect(resolveLanguageVariant(feature({ "name:EN": "London" }), "en")).toBe("London");
  });

  it("prefers a lowercase code before the alphabetical step", () => {
    expectAllValid("en", ["Greater London", "London"]);
    const f = feature({ name: "Londres", "name:EN": "Greater London", "name:en": "London" });
    expect(resolveLanguageVariant(f, "en")).toBe("London");
  });

  it("keeps every variant equal to name and picks by character-code order", () => {
    expectAllValid("fr", ["MONTRÉAL", "montréal"]);
    const tags = { name: "Montréal", "name:fr-FR": "MONTRÉAL", "name:fr-CA": "montréal" };
    for (const variant of [tags, reversed(tags)]) {
      expect(resolveLanguageVariant(feature(variant), "fr")).toBe("montréal");
    }
    expectAllValid("fr", ["Mont-Réal"]);
    const withOther = feature({ ...tags, "name:fr-BE": "Mont-Réal" });
    expect(resolveLanguageVariant(withOther, "fr")).toBe("montréal");
  });

  it("normalizes values before checking them", () => {
    const decomposedCacak = "C\u030Cac\u030Cak";
    expect(resolveLanguageVariant(feature({ "name:sr-Latn": decomposedCacak }), "sr")).toBe(
      "\u010Ca\u010Dak",
    );
    expect(resolveLanguageVariant(feature({ "name:sr-Latn": "Montre\u0301al" }), "sr")).toBe(
      undefined,
    );
    expect(resolveLanguageVariant(feature({ "name:sr-Latn": "Montréal" }), "sr")).toBe(undefined);
    expectValidatedTextsNormalized();
  });
});

describe("findSerbianVariant", () => {
  it("converts a lone bare Cyrillic name:sr (fixture sr-bare-cyrillic without name:sr-Latn)", () => {
    const { feature: tran } = loadFixture("sr-bare-cyrillic");
    delete tran.tags["name:sr-Latn"];
    expect(find(tran)).toEqual({ latin: "Trn", cyrillic: "Трн" });
  });

  it("converts a lone name:sr-Cyrl (fixture sr-cyrl-only)", () => {
    expect(find(loadFixture("sr-cyrl-only").feature)).toEqual({
      latin: "Spomenik Vukadinu J. Ćamarčiću",
      cyrillic: "Споменик Вукадину Ј. Ћамарчићу",
    });
  });

  it("prefers the bare tag over name:sr-Cyrl", () => {
    const f = feature({
      name: "Петроварадин",
      "name:sr": "Нови Сад",
      "name:sr-Cyrl": "Петроварадин",
    });
    expect(find(f)).toEqual({ latin: "Novi Sad", cyrillic: "Нови Сад" });
    const swapped = feature({
      name: "Петроварадин",
      "name:sr": "Петроварадин",
      "name:sr-Cyrl": "Нови Сад",
    });
    expect(find(swapped)).toEqual({ latin: "Petrovaradin", cyrillic: "Петроварадин" });
  });

  it("groups name:sr_Cyrl like name:sr-Cyrl", () => {
    expect(find(feature({ "name:sr_Cyrl": "Нови Сад" }))).toEqual({
      latin: "Novi Sad",
      cyrillic: "Нови Сад",
    });
  });

  it("prefers a lowercase code, as resolveLanguageVariant does", () => {
    const f = feature({ name: "Beograd", "name:SR": "Земун", "name:sr": "Нови Сад" });
    expect(find(f)).toEqual({ latin: "Novi Sad", cyrillic: "Нови Сад" });
  });

  it("breaks a tie between suffixed Cyrillic tags by plain character-code order, whatever the order of the tags", () => {
    const tags = { "name:sr_Cyrl": "Нови Сад", "name:sr-Cyrl": "Петроварадин" };
    for (const variant of [tags, reversed(tags)]) {
      expect(find(feature(variant))).toEqual({ latin: "Petrovaradin", cyrillic: "Петроварадин" });
    }
  });

  it("returns nothing without sr tags or extraCandidate", () => {
    expect(find(feature({ name: "Нови Сад", "name:ru": "Нови-Сад" }))).toBe(undefined);
  });

  it("converts a Cyrillic extraCandidate", () => {
    expect(find(feature({ name: "Нови Сад" }), "Нови Сад")).toEqual({
      latin: "Novi Sad",
      cyrillic: "Нови Сад",
    });
  });

  it("uses a Latin extraCandidate directly", () => {
    expect(find(feature({ name: "Novi Sad" }), "Novi Sad")).toEqual({ latin: "Novi Sad" });
  });

  it("prefers a Cyrillic tag over extraCandidate", () => {
    expect(find(feature({ "name:sr-Cyrl": "Београд" }), "Novi Sad")).toEqual({
      latin: "Beograd",
      cyrillic: "Београд",
    });
  });

  it("never takes a Latin tag as a candidate", () => {
    const f = feature({ "name:sr-Cyrl": "Нови Сад", "name:sr-Latn": "Neoplanta" });
    expect(realValidateLanguage("sr", "Neoplanta")).toBe(true);
    expect(find(f)).toEqual({ latin: "Novi Sad", cyrillic: "Нови Сад" });
    const bareLatin = feature({ "name:sr": "Neoplanta", "name:sr-Cyrl": "Нови Сад" });
    expect(find(bareLatin)).toEqual({ latin: "Novi Sad", cyrillic: "Нови Сад" });
    expect(find(feature({ "name:sr-Latn": "Neoplanta" }))).toBe(undefined);
  });

  it("returns nothing for an extraCandidate that is neither Latin nor Cyrillic Serbian", () => {
    expect(find(feature({}), "Αθήνα")).toBe(undefined);
    expect(find(feature({}), "Montréal")).toBe(undefined);
  });

  it("never collects name:sr-Latn:x-translit", () => {
    expect(find(feature({ "name:sr-Latn:x-translit": "Novi Sad" }))).toBe(undefined);
    expect(find(feature({ "name:sr-Latn:x-translit": "Нови Сад" }))).toBe(undefined);
  });

  it("ignores a blank name:sr", () => {
    expect(find(feature({ "name:sr": "  " }))).toBe(undefined);
    expect(find(feature({ "name:sr": "" }), "Нови Сад")).toEqual({
      latin: "Novi Sad",
      cyrillic: "Нови Сад",
    });
  });

  it("drops a Cyrillic candidate whose conversion is not valid Serbian Latin", () => {
    expect(SerbianTransliteration.toLatin("София")).toBe("Sofiя");
    expect(find(feature({ "name:sr-Cyrl": "София" }))).toBe(undefined);
    expect(find(feature({}), "София")).toBe(undefined);
    expect(find(feature({ "name:sr": "София", "name:sr-Cyrl": "Софија" }))).toEqual({
      latin: "Sofija",
      cyrillic: "Софија",
    });
  });

  it("normalizes a conversion before checking it", () => {
    const cyrillic = "ц\u030Cа";
    expect(cyrillic.normalize("NFC")).toBe(cyrillic);
    expect(SerbianTransliteration.toLatin(cyrillic)).toBe("c\u030Ca");
    const result = find(feature({ "name:sr-Cyrl": cyrillic }));
    expect(result).toEqual({ latin: "\u010Da", cyrillic });
    expect([...(result?.latin ?? "")]).toHaveLength(2);
    expect(find(feature({ "name:sr-Cyrl": "Бео\u0301град" }))).toBe(undefined);
    expect(SerbianTransliteration.toLatin("Бео\u0301град").normalize("NFC")).toBe("Beógrad");
    expect(realValidateLanguage("sr", "Beógrad")).toBe(false);
    expectValidatedTextsNormalized();
  });

  it("converts only whole-Cyrillic text", () => {
    const mixed = "Бачка Топола / Topolya";
    expect(SerbianTransliteration.isCyrillic(mixed)).toBe(true);
    expect(find(feature({ "name:sr": mixed }))).toBe(undefined);
    expect(find(feature({}), mixed)).toBe(undefined);
  });
});

describe("script tests", () => {
  it("isCyrillicScript", () => {
    for (const text of ["Нови Сад", "Яя"]) expect(isCyrillicScript(text)).toBe(true);
    for (const text of ["Бачка Топола / Topolya", "Sofiя", "Montréal", "123", "", "  "])
      expect(isCyrillicScript(text)).toBe(false);
  });

  it("hasLatinLetter", () => {
    for (const text of [
      "Montréal",
      "Novi Sad",
      "Đakovo",
      "\u02BBŌma\u02BBo",
      "Sofiя",
      "Бачка Топола / Topolya",
    ])
      expect(hasLatinLetter(text)).toBe(true);
    for (const text of ["Монреал", "Яя", "Αθήνα", "123", "", "  ", "\u216B"])
      expect(hasLatinLetter(text)).toBe(false);
  });

  it("hasCyrillicLetter", () => {
    for (const text of ["Яя", "Монреал", "Sofiя"]) expect(hasCyrillicLetter(text)).toBe(true);
    for (const text of ["Montréal", "Αθήνα", "123", "", "  ", "\u0483"])
      expect(hasCyrillicLetter(text)).toBe(false);
  });

  it("never relies on SerbianTransliteration.isCyrillic", () => {
    expect(SerbianTransliteration.isCyrillic("Яя")).toBe(false);
    const spy = vi.spyOn(SerbianTransliteration, "isCyrillic");
    expect(isCyrillicScript("Яя")).toBe(true);
    expect(hasLatinLetter("Яя")).toBe(false);
    expect(hasCyrillicLetter("Яя")).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
