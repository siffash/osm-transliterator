import { describe, expect, it } from "vitest";
import {
  BUILD_BOUNDARIES_SQL,
  buildLocateQuery,
  buildLocation,
  type CountryBoundary,
} from "./boundaries";

const COUNTRIES = new Map<string, CountryBoundary>([
  ["CA", { id: "R1428125", defaultLanguage: "en" }],
  ["FR", { id: "R2202162" }],
]);

describe("buildLocation", () => {
  it("keeps the boundaries in their order, with default_language only where there is one", () => {
    expect(
      buildLocation(
        [
          { id: "R2", level: 8 },
          { id: "W3", level: 6, defaultLanguage: " " },
          { id: "R1", level: 2, defaultLanguage: "en", countryCode: "ca" },
        ],
        "us",
        COUNTRIES,
      ),
    ).toEqual({
      location: {
        chain: [
          { id: "R2" },
          { id: "W3", defaultLanguage: " " },
          { id: "R1", defaultLanguage: "en" },
        ],
        countryCode: "ca",
      },
      withoutCountry: false,
    });
  });

  it("takes the first country code among the boundaries, before the grid's", () => {
    const { location } = buildLocation(
      [
        { id: "R2", level: 2, countryCode: "hk" },
        { id: "R1", level: 2, countryCode: "cn" },
      ],
      "cn",
      COUNTRIES,
    );
    expect(location.countryCode).toBe("hk");
  });

  it("adds the country boundary of the grid's code when no boundary is at admin_level 2", () => {
    expect(
      buildLocation([{ id: "R61549", level: 4, defaultLanguage: "fr" }], "ca", COUNTRIES),
    ).toEqual({
      location: {
        chain: [
          { id: "R61549", defaultLanguage: "fr" },
          { id: "R1428125", defaultLanguage: "en" },
        ],
        countryCode: "ca",
      },
      withoutCountry: false,
    });
    expect(buildLocation([], "fr", COUNTRIES).location.chain).toEqual([{ id: "R2202162" }]);
  });

  it("leaves the chain without a country, and says so, when the code has no boundary", () => {
    expect(buildLocation([{ id: "R5", level: 8 }], "de", COUNTRIES)).toEqual({
      location: { chain: [{ id: "R5" }], countryCode: "de" },
      withoutCountry: true,
    });
  });

  it("gives no country code and no country boundary when nothing has a code", () => {
    expect(buildLocation([], undefined, COUNTRIES)).toEqual({
      location: { chain: [] },
      withoutCountry: true,
    });
  });

  it("adds nothing when a boundary at admin_level 2 has no code", () => {
    expect(buildLocation([{ id: "R9", level: 2 }], "ca", COUNTRIES)).toEqual({
      location: { chain: [{ id: "R9" }], countryCode: "ca" },
      withoutCountry: false,
    });
  });

  it("does not share the country boundary's object between locations", () => {
    const first = buildLocation([], "ca", COUNTRIES).location.chain[0];
    expect(first).toEqual(COUNTRIES.get("CA"));
    expect(first).not.toBe(COUNTRIES.get("CA"));
  });
});

describe("buildLocateQuery", () => {
  it("asks country_osm_grid's copy only when the database has one", () => {
    expect(buildLocateQuery(true)).toContain("osm_transliterator_country_grid");
    expect(buildLocateQuery(false)).not.toContain("osm_transliterator_country_grid");
    expect(buildLocateQuery(false)).toContain("NULL::text AS grid_country");
  });
});

describe("BUILD_BOUNDARIES_SQL", () => {
  it("computes nothing per piece beside the subdivision, which would repeat it for every piece", () => {
    const columns = BUILD_BOUNDARIES_SQL.slice(0, BUILD_BOUNDARIES_SQL.indexOf("FROM"));
    expect(columns.match(/\b[A-Za-z_]+\(/g)).toEqual(["ST_Subdivide("]);
  });
});
