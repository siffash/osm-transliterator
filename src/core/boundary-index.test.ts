import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/fixtures";
import { type BoundaryChainItem, findChainDefaultLanguage } from "./boundary-index";

describe("findChainDefaultLanguage", () => {
  it("returns the province's value for Quebec in Canada (province fr, country en)", () => {
    const { chain } = loadFixture("montreal").location;
    expect(chain.find(item => item.id === "R61549")?.defaultLanguage).toBe("fr");
    expect(chain.find(item => item.id === "R1428125")?.defaultLanguage).toBe("en");
    expect(findChainDefaultLanguage(chain)).toBe("fr");
  });

  it("returns nothing when no boundary in the chain has defaultLanguage", () => {
    expect(findChainDefaultLanguage([{ id: "R1" }, { id: "R2" }, { id: "R3" }])).toBeUndefined();
  });

  it("returns nothing for an empty chain", () => {
    expect(findChainDefaultLanguage([])).toBeUndefined();
  });

  it("returns a list with a suffix exactly as written: not split, not stripped", () => {
    expect(
      findChainDefaultLanguage([
        { id: "R1", defaultLanguage: "sr-Cyrl;en" },
        { id: "R2", defaultLanguage: "hu" },
      ]),
    ).toBe("sr-Cyrl;en");
  });

  it("does not trim or lower-case the value it returns", () => {
    expect(findChainDefaultLanguage([{ id: "R1", defaultLanguage: " SR_Cyrl ; EN " }])).toBe(
      " SR_Cyrl ; EN ",
    );
  });

  it("skips a blank value on the nearest boundary and walks on", () => {
    const chain = [
      { id: "R1", defaultLanguage: "" },
      { id: "R2", defaultLanguage: " \t\n" },
      { id: "R3" },
      { id: "R4", defaultLanguage: "fr" },
      { id: "R5", defaultLanguage: "en" },
    ];
    expect(findChainDefaultLanguage(chain)).toBe("fr");
  });

  it("returns nothing when every defaultLanguage is blank", () => {
    expect(
      findChainDefaultLanguage([
        { id: "R1", defaultLanguage: "" },
        { id: "R2", defaultLanguage: "   " },
      ]),
    ).toBeUndefined();
  });

  it("keeps no cache and leaves the chain as it was", () => {
    const chain: BoundaryChainItem[] = [{ id: "R1", defaultLanguage: "fr" }, { id: "R2" }];
    const before = structuredClone(chain);
    expect(findChainDefaultLanguage(chain)).toBe("fr");
    expect(chain).toEqual(before);
    chain[0].defaultLanguage = "de";
    expect(findChainDefaultLanguage(chain)).toBe("de");
    expect(findChainDefaultLanguage([{ id: "R1", defaultLanguage: "it" }])).toBe("it");
  });
});
