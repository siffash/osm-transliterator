import { describe, expect, it } from "vitest";
import { mergeNames, type TagList, plainKey } from "./name-export";

const FILE: TagList = [
  ["place", "town"],
  ["name", "Saint-Jérôme"],
  ["name:fr", "Saint-Jérôme"],
];

describe("mergeNames", () => {
  it("leaves a feature whose tags equal the file's unchanged", () => {
    expect(mergeNames(FILE, Object.fromEntries(FILE))).toEqual({ kind: "unchanged" });
  });

  it("adds the new name keys after the file's tags, sorted by key", () => {
    const result = mergeNames(FILE, {
      ...Object.fromEntries(FILE),
      "name:ru:x-translit": "Сен-Жером",
      "name:fr:x-translit": "Saint-Jérôme",
    });
    expect(result).toEqual({
      kind: "changed",
      tags: [
        ...FILE,
        ["name:fr:x-translit", "Saint-Jérôme"],
        ["name:ru", "Сен-Жером"],
        ["name:ru:x-translit", "Сен-Жером"],
      ],
      added: 2,
      plain: 1,
    });
  });

  it("refuses a changed value, naming the key and both values", () => {
    const result = mergeNames(FILE, { ...Object.fromEntries(FILE), "name:fr": "Saint-Jerome" });
    expect(result).toEqual({
      kind: "mismatch",
      reason: 'name:fr is "Saint-Jérôme" in the file but "Saint-Jerome" in features',
    });
    expect(mergeNames(FILE, { ...Object.fromEntries(FILE), place: "city" })).toEqual({
      kind: "mismatch",
      reason: 'place is "town" in the file but "city" in features',
    });
    const serbian: TagList = [["name:sr", "Улица"]];
    expect(mergeNames(serbian, { "name:sr": "Ulica" })).toEqual({
      kind: "mismatch",
      reason: 'name:sr is "Улица" in the file but "Ulica" in features',
    });
  });

  it("refuses a key of the file that features lacks, a name key included", () => {
    expect(mergeNames(FILE, { place: "town", name: "Saint-Jérôme" })).toEqual({
      kind: "mismatch",
      reason: 'the file has name:fr="Saint-Jérôme", but features has no name:fr',
    });
  });

  it.each([
    "wikidata",
    "name:de",
    "name:sr:x-translit",
    "name:xx:x-translit",
    "name:de-AT:x-translit",
  ])("refuses a key that features has and the file lacks, unless it is a marker: %s", key => {
    expect(mergeNames(FILE, { ...Object.fromEntries(FILE), [key]: "Q1" })).toEqual({
      kind: "mismatch",
      reason: `features has ${key}="Q1", which the file does not have`,
    });
  });

  it("treats the bare name as an ordinary key", () => {
    expect(mergeNames([["place", "town"]], { place: "town", name: "X" })).toEqual({
      kind: "mismatch",
      reason: 'features has name="X", which the file does not have',
    });
  });

  it("also writes each marker's value under the plain key where it is missing", () => {
    const result = mergeNames(FILE, {
      ...Object.fromEntries(FILE),
      "name:ru:x-translit": "Сен-Жером",
      "name:fr:x-translit": "ignored",
      "name:sr-Latn:x-translit": "Sen Žerom",
    });
    expect(result).toEqual({
      kind: "changed",
      tags: [
        ...FILE,
        ["name:fr:x-translit", "ignored"],
        ["name:ru", "Сен-Жером"],
        ["name:ru:x-translit", "Сен-Жером"],
        ["name:sr-Latn", "Sen Žerom"],
        ["name:sr-Latn:x-translit", "Sen Žerom"],
      ],
      added: 3,
      plain: 2,
    });
  });

  it("never replaces an existing plain key, human or not", () => {
    const file: TagList = [
      ["name", "Москва"],
      ["name:en", "Moscow"],
      ["name:sr-Latn", "Moskva"],
    ];
    const result = mergeNames(file, {
      ...Object.fromEntries(file),
      "name:en:x-translit": "Moskva",
      "name:sr-Latn:x-translit": "Moskva",
    });
    expect(result).toMatchObject({ kind: "changed", added: 2, plain: 0 });
  });

  it("writes the plain key of a marker the file already has, as a change of its own", () => {
    const file: TagList = [
      ["name", "Москва"],
      ["name:en:x-translit", "Moskva"],
    ];
    expect(mergeNames(file, Object.fromEntries(file))).toEqual({
      kind: "changed",
      tags: [...file, ["name:en", "Moskva"]],
      added: 0,
      plain: 1,
    });
    const done: TagList = [...file, ["name:en", "Moskva"]];
    expect(mergeNames(done, Object.fromEntries(done))).toEqual({ kind: "unchanged" });
  });
});

describe("plainKey", () => {
  it("maps the markers of the 52 and Serbian's Latin marker", () => {
    expect(plainKey("name:fr:x-translit")).toBe("name:fr");
    expect(plainKey("name:zh:x-translit")).toBe("name:zh");
    expect(plainKey("name:sr-Latn:x-translit")).toBe("name:sr-Latn");
  });

  it("leaves every other key alone", () => {
    expect(plainKey("name:sr:x-translit")).toBeUndefined();
    expect(plainKey("name:xx:x-translit")).toBeUndefined();
    expect(plainKey("name:fr-CA:x-translit")).toBeUndefined();
    expect(plainKey("name:fr")).toBeUndefined();
    expect(plainKey("old_name:fr:x-translit")).toBeUndefined();
    expect(plainKey("name:fr:x-translit:extra")).toBeUndefined();
  });
});
