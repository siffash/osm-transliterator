import { describe, expect, it, vi } from "vitest";
import { createLocator } from "../index";
import { type CountryBoundary, createNominatimAdapter } from "./nominatim";

const NOMINATIM_URL = process.env.NOMINATIM_URL;
if (!NOMINATIM_URL) throw new Error("Set NOMINATIM_URL to the Task 10 Nominatim instance");

const MONTREAL = { lat: 45.5017, lon: -73.5673 };
const OPEN_WATER = { lat: 30, lon: -40 };
const SAINT_JEROME = { lat: 45.7804, lon: -74.0036 };
const QUEBEC = "R61549";
const CANADA = { id: "R1428125", defaultLanguage: "en" };

const adapterWith = (countries: Record<string, CountryBoundary> = {}) => {
  const findCountryBoundary = vi.fn(async (code: string) => countries[code]);
  const adapter = createNominatimAdapter({ nominatimUrl: NOMINATIM_URL, findCountryBoundary });
  return { adapter, findCountryBoundary };
};

describe("adapter/nominatim against the real instance", () => {
  it("finds Quebec's boundary, with default_language fr, and country code ca for Montreal", async () => {
    const { adapter } = adapterWith();
    const { location } = await adapter.locate(MONTREAL.lat, MONTREAL.lon);
    console.log("Montreal chain:", JSON.stringify(location.chain));
    expect(location.chain).toContainEqual({ id: QUEBEC, defaultLanguage: "fr" });
    expect(location.chain.every(item => /^[NWR]\d+$/.test(item.id))).toBe(true);
    expect(location.countryCode).toBe("ca");
  });

  it("takes the country from findCountryBoundary, not from Nominatim", async () => {
    const { adapter, findCountryBoundary } = adapterWith({ ca: CANADA });
    const { location } = await adapter.locate(MONTREAL.lat, MONTREAL.lon);
    expect(location.chain.at(-1)).toStrictEqual(CANADA);
    expect(findCountryBoundary).toHaveBeenCalledTimes(1);
    expect(findCountryBoundary).toHaveBeenCalledWith("ca");
  });

  it("reads the data date from /status as an exact UTC time", async () => {
    const { adapter } = adapterWith();
    const dataDate = await adapter.readDataDate();
    console.log("Nominatim data date:", dataDate);
    expect(dataDate).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/);
  });

  it("finds Quebec's default_language fr for the style check, and leaves out an unknown relation", async () => {
    const { adapter } = adapterWith();
    expect(await adapter.findDefaultLanguages([QUEBEC, "R999999999999"])).toStrictEqual(
      new Map([[QUEBEC, "fr"]]),
    );
  });

  it("gives no hierarchy for open water", async () => {
    const { adapter, findCountryBoundary } = adapterWith({ ca: CANADA });
    expect(await adapter.locate(OPEN_WATER.lat, OPEN_WATER.lon)).toStrictEqual({
      location: { chain: [] },
      ignoredEntries: [],
    });
    expect(findCountryBoundary).not.toHaveBeenCalled();
  });

  it("gives library users the adapter's own location through createLocator", async () => {
    const { adapter } = adapterWith();
    const locate = createLocator({ nominatimUrl: NOMINATIM_URL });
    const location = await locate(SAINT_JEROME.lat, SAINT_JEROME.lon);
    expect(location).toStrictEqual(
      (await adapter.locate(SAINT_JEROME.lat, SAINT_JEROME.lon)).location,
    );
    expect(location.chain).toContainEqual({ id: QUEBEC, defaultLanguage: "fr" });
    expect(location.countryCode).toBe("ca");
    expect(await locate(OPEN_WATER.lat, OPEN_WATER.lon)).toStrictEqual({ chain: [] });
  });
});
