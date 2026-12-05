import { describe, expect, it } from "vitest";
import { COUNTRY_LANGUAGES, lookupCountryLanguage } from "./country-languages";
import { SUPPORTED_LANGUAGES } from "./language-resolver";

describe("COUNTRY_LANGUAGES", () => {
  it("maps two lower-case letters to one of the 52", () => {
    const entries = Object.entries(COUNTRY_LANGUAGES);
    expect(entries.length).toBeGreaterThan(0);
    for (const [code, language] of entries) {
      expect(code).toMatch(/^[a-z]{2}$/);
      expect(SUPPORTED_LANGUAGES).toContain(language);
    }
  });

  it.each([
    ["pl", "pl"],
    ["ru", "ru"],
    ["jp", "ja"],
    ["es", "es"],
    ["us", "en"],
    ["rs", "sr"],
    ["me", "sr"],
  ])("maps %s to %s", (code, language) => {
    expect(COUNTRY_LANGUAGES[code]).toBe(language);
  });

  it.each(["be", "ch", "ca", "fi", "no"])("has no entry for %s", code => {
    expect(Object.hasOwn(COUNTRY_LANGUAGES, code)).toBe(false);
  });
});

describe("lookupCountryLanguage", () => {
  it("trims and lower-cases its input", () => {
    expect(lookupCountryLanguage("PL")).toBe("pl");
    expect(lookupCountryLanguage(" Jp ")).toBe("ja");
  });

  it.each([["xx"], [""], ["   "], [undefined], ["constructor"], ["toString"]])(
    "returns nothing for %j",
    code => {
      expect(lookupCountryLanguage(code)).toBeUndefined();
    },
  );
});
