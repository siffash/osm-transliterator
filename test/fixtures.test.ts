import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIXTURE_NAMES, loadAllFixtures, loadFixture } from "./fixtures";

describe("test fixtures", () => {
  it("lists exactly the JSON files in test/fixtures", () => {
    const files = readdirSync(new URL("./fixtures/", import.meta.url))
      .filter(file => file.endsWith(".json"))
      .map(file => file.slice(0, -".json".length))
      .sort();
    expect(files).toEqual([...FIXTURE_NAMES].sort());
  });

  it("loads every fixture with the Section 7.1 shapes", () => {
    expect(loadAllFixtures().map(fx => fx.fixture)).toEqual([...FIXTURE_NAMES]);
  });

  it("gives every fixture its own feature", () => {
    const ids = loadAllFixtures().map(fx => `${fx.feature.osmType}${fx.feature.osmId}`);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("returns a fresh copy on every call", () => {
    const first = loadFixture("sr-bare-cyrillic");
    delete first.feature.tags["name:sr-Latn"];
    expect(loadFixture("sr-bare-cyrillic").feature.tags["name:sr-Latn"]).toBe("Trn");
  });

  it("types the feature for planFeature", () => {
    const { feature, location } = loadFixture("montreal");
    const osmType: "N" | "W" | "R" = feature.osmType;
    expect(osmType).toBe("N");
    expect(location.chain.find(item => item.id === "R61549")?.defaultLanguage).toBe("fr");
  });
});
