import { describe, expect, it } from "vitest";
import { normalizeForComparison, normalizeText, readNameTags } from "./normalize";

describe("normalizeText", () => {
  it("applies NFC and trims", () => {
    expect(normalizeText("  Montre\u0301al\t\n")).toBe("Montréal");
  });

  it("keeps inner whitespace and case", () => {
    expect(normalizeText(" Novi  Sad ")).toBe("Novi  Sad");
  });
});

describe("normalizeForComparison", () => {
  it("normalizes and lower-cases", () => {
    expect(normalizeForComparison(" MONTRE\u0301AL ")).toBe("montréal");
  });
});

describe("readNameTags", () => {
  it("reads only name and name:* keys, normalized, skipping blanks", () => {
    const tags = {
      name: " Montre\u0301al ",
      "name:fr": "Montréal",
      "name:en": "  ",
      "name:sr-Latn:x-translit": "Montreal ",
      old_name: "Ville-Marie",
      namefoo: "x",
      place: "city",
    };
    expect([...readNameTags({ tags })]).toEqual([
      ["name", "Montréal"],
      ["name:fr", "Montréal"],
      ["name:sr-Latn:x-translit", "Montreal"],
    ]);
  });
});
