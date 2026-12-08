import * as library from "transliterate-any-to-any";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createLocator,
  type CountryBoundary,
  type Feature,
  type FeatureLocation,
  type Fetch,
  type Fill,
  type Language,
  NominatimUnavailableError,
  planFeature,
  SUPPORTED_LANGUAGES,
  transliterateFeature,
  transliterateFeatures,
} from "./index";

vi.mock("transliterate-any-to-any", async importOriginal => {
  const actual = await importOriginal<typeof import("transliterate-any-to-any")>();
  return { ...actual, transliterate: vi.fn(actual.transliterate) };
});

const transliterateSpy = vi.mocked(library.transliterate);

const actual = await vi.importActual<typeof import("transliterate-any-to-any")>(
  "transliterate-any-to-any",
);

beforeEach(() => {
  transliterateSpy.mockReset();
  transliterateSpy.mockImplementation(actual.transliterate);
});

const SAINT_JEROME: Feature = {
  osmType: "N",
  osmId: 1,
  tags: { place: "town", name: "Saint-Jérôme" },
};

const QUEBEC: FeatureLocation = {
  chain: [{ id: "R61549", defaultLanguage: "fr" }],
  countryCode: "ca",
};

const translitKeys = (tags: Record<string, string>): string[] =>
  Object.keys(tags).filter(key => key.endsWith(":x-translit"));

describe("the library's types", () => {
  it("types fill languages and targetLangs as the library's Language", () => {
    expectTypeOf<Fill["fromLanguage"]>().toEqualTypeOf<Language>();
    expectTypeOf<Fill["toLanguage"]>().toEqualTypeOf<Language>();
    expectTypeOf(SUPPORTED_LANGUAGES).toEqualTypeOf<readonly Language[]>();
    expect(SUPPORTED_LANGUAGES).toHaveLength(52);
  });
});

describe("planFeature's targetLangs", () => {
  const targetsOf = (targetLangs?: readonly Language[]): string[] => {
    const { fills, directWrites } = planFeature(SAINT_JEROME, QUEBEC, { targetLangs });
    return [...fills.map(fill => fill.key), ...directWrites.map(write => write.key)].sort();
  };

  it("plans every language when left out, and the options argument may be left out", () => {
    expect(targetsOf()).toHaveLength(52);
    expect(planFeature(SAINT_JEROME, QUEBEC)).toEqual(planFeature(SAINT_JEROME, QUEBEC, {}));
  });

  it("plans only the listed languages, whatever their order and repeats", () => {
    expect(targetsOf(["sr", "fr", "de", "fr"])).toEqual([
      "name:de:x-translit",
      "name:fr:x-translit",
      "name:sr-Latn:x-translit",
    ]);
    expect(targetsOf(["de", "sr", "fr"])).toEqual(targetsOf(["sr", "fr", "de", "fr"]));
  });

  it("plans nothing for an empty list", () => {
    expect(targetsOf([])).toEqual([]);
  });

  it("rejects a targetLangs that is not an array", () => {
    expect(() =>
      planFeature(SAINT_JEROME, QUEBEC, { targetLangs: "fr,de" as unknown as Language[] }),
    ).toThrow(new TypeError('targetLangs must be an array of language codes, e.g. ["fr", "de"]'));
  });

  it("rejects codes outside the 52, upper case included, naming each once", () => {
    const call = () =>
      planFeature(SAINT_JEROME, QUEBEC, {
        targetLangs: ["fr", "FR", "xx", "xx"] as unknown as Language[],
      });
    expect(call).toThrow(RangeError);
    expect(call).toThrow(
      `targetLangs contains unsupported language code(s): "FR", "xx". Supported codes: ${[...SUPPORTED_LANGUAGES].sort().join(",")}`,
    );
  });
});

describe("transliterateFeature", () => {
  it("adds the README example's names and keeps the feature's own tags", async () => {
    const result = await transliterateFeature(SAINT_JEROME, QUEBEC);
    expect(result.noPrimarySource).toBe(false);
    expect(result.added["name:fr:x-translit"]).toBe("Saint-Jérôme");
    expect(result.added["name:ru:x-translit"]).toBe("Сен-Жером");
    expect(result.added["name:sr-Latn:x-translit"]).toBe("Sen Žerom");
    expect(translitKeys(result.added)).toHaveLength(52);
    expect(Object.keys(result.added)).toEqual(translitKeys(result.added));
    expect(result.tags).toEqual({ ...SAINT_JEROME.tags, ...result.added });
    expect(result.skipped).toEqual({ validation: 0, emptyResult: 0, transliterationError: 0 });
    expect(result.warnings).toEqual([]);
    expect(SAINT_JEROME.tags).toEqual({ place: "town", name: "Saint-Jérôme" });
  });

  it("gives the same names as planFeature followed by the library's transliterate", async () => {
    const { fills, directWrites } = planFeature(SAINT_JEROME, QUEBEC);
    const expected: Record<string, string> = {};
    for (const write of directWrites) expected[write.key] = write.value;
    for (const fill of fills) {
      expected[fill.key] = await library.transliterate(fill.text, {
        from: fill.fromLanguage,
        to: fill.toLanguage,
        spelling: "established",
      });
    }
    expect((await transliterateFeature(SAINT_JEROME, QUEBEC)).added).toEqual(expected);
  });

  it("asks for each name with its source language and the established spelling", async () => {
    await transliterateFeature(SAINT_JEROME, QUEBEC, { targetLangs: ["ru"] });
    expect(transliterateSpy).toHaveBeenCalledTimes(1);
    expect(transliterateSpy).toHaveBeenCalledWith(["Saint-Jérôme"], {
      from: "fr",
      to: "ru",
      spelling: "established",
    });
  });

  it("honours targetLangs", async () => {
    const result = await transliterateFeature(SAINT_JEROME, QUEBEC, { targetLangs: ["de", "sr"] });
    expect(Object.keys(result.added).sort()).toEqual([
      "name:de:x-translit",
      "name:sr-Latn:x-translit",
    ]);
  });

  it("adds nothing and calls nothing for a feature with no usable source name", async () => {
    const result = await transliterateFeature(
      { osmType: "W", osmId: 2, tags: { place: "town" } },
      {
        chain: [],
      },
    );
    expect(result).toEqual({
      tags: { place: "town" },
      added: {},
      noPrimarySource: true,
      skipped: { validation: 0, emptyResult: 0, transliterationError: 0 },
      warnings: [],
    });
    expect(transliterateSpy).not.toHaveBeenCalled();
  });

  it("never replaces a tag the feature has, a blank one included", async () => {
    const own = {
      "name:ru:x-translit": "Сен-Жером (old)",
      "name:uk:x-translit": " ",
      "name:fr:x-translit": "",
    };
    const feature: Feature = { ...SAINT_JEROME, tags: { ...SAINT_JEROME.tags, ...own } };
    const planned = planFeature(feature, QUEBEC, { targetLangs: ["ru", "uk", "fr", "de"] });
    expect([...planned.fills, ...planned.directWrites].map(entry => entry.key).sort()).toEqual([
      "name:de:x-translit",
      "name:fr:x-translit",
      "name:uk:x-translit",
    ]);
    const result = await transliterateFeature(feature, QUEBEC, {
      targetLangs: ["ru", "uk", "fr", "de"],
    });
    expect(result.added).toEqual({ "name:de:x-translit": "Saint-Jérôme" });
    expect(result.tags).toEqual({ ...feature.tags, "name:de:x-translit": "Saint-Jérôme" });
  });

  it("skips, counts and reports a failing or empty transliteration, and keeps the rest", async () => {
    transliterateSpy.mockImplementation((async (texts: string[], { to }: { to: Language }) => {
      if (to === "ru") throw new Error("boom");
      if (to === "uk") return texts.map(() => " ");
      return texts.map(text => `${text}@${to}`);
    }) as unknown as typeof library.transliterate);
    const result = await transliterateFeature(SAINT_JEROME, QUEBEC, {
      targetLangs: ["de", "ru", "uk"],
    });
    expect(result.added).toEqual({ "name:de:x-translit": "Saint-Jérôme@de" });
    expect(result.skipped).toEqual({ validation: 0, emptyResult: 1, transliterationError: 1 });
    expect(result.warnings).toEqual([
      "Transliteration fr->ru failed for a batch of 1 text: boom; retrying one text at a time",
      'Transliteration fr->ru failed for N1 "Saint-Jérôme": boom; skipped',
    ]);
  });
});

describe("transliterateFeatures", () => {
  const town = (osmId: number, name: string): Feature => ({
    osmType: "N",
    osmId,
    tags: { place: "town", name },
  });

  it("gives each feature what transliterateFeature gives it, in the order given", async () => {
    const features = [town(1, "Saint-Jérôme"), town(2, "Trois-Rivières"), town(3, "Lévis")];
    const batch = await transliterateFeatures(
      features.map(feature => ({ feature, location: QUEBEC })),
    );
    const singles = await Promise.all(
      features.map(feature => transliterateFeature(feature, QUEBEC)),
    );
    expect(batch.features).toEqual(
      singles.map(({ tags, added, noPrimarySource }) => ({ tags, added, noPrimarySource })),
    );
    expect(batch.skipped).toEqual({ validation: 0, emptyResult: 0, transliterationError: 0 });
    expect(batch.warnings).toEqual([]);
  });

  it("asks once per language pair for the whole list", async () => {
    const features = [town(1, "Saint-Jérôme"), town(2, "Trois-Rivières")];
    await transliterateFeatures(
      features.map(feature => ({ feature, location: QUEBEC })),
      { targetLangs: ["ru", "uk"] },
    );
    expect(transliterateSpy).toHaveBeenCalledTimes(2);
    expect(transliterateSpy).toHaveBeenCalledWith(["Saint-Jérôme", "Trois-Rivières"], {
      from: "fr",
      to: "ru",
      spelling: "established",
    });
  });

  it("keeps each feature's results to itself, a skipped one included", async () => {
    const result = await transliterateFeatures(
      [
        { feature: town(1, "Saint-Jérôme"), location: QUEBEC },
        { feature: { osmType: "W", osmId: 1, tags: { place: "town" } }, location: { chain: [] } },
        { feature: town(3, "Lévis"), location: QUEBEC },
      ],
      { targetLangs: ["ru"] },
    );
    expect(result.features.map(feature => feature.added)).toEqual([
      { "name:ru:x-translit": "Сен-Жером" },
      {},
      { "name:ru:x-translit": "Леви" },
    ]);
    expect(result.features.map(feature => feature.noPrimarySource)).toEqual([false, true, false]);
  });

  it("gives an empty result for an empty list", async () => {
    expect(await transliterateFeatures([])).toEqual({
      features: [],
      skipped: { validation: 0, emptyResult: 0, transliterationError: 0 },
      warnings: [],
    });
    expect(transliterateSpy).not.toHaveBeenCalled();
  });

  it("rejects a list that has a feature twice, before transliterating anything", async () => {
    const twice = [
      { feature: town(1, "Saint-Jérôme"), location: QUEBEC },
      { feature: town(1, "Lévis"), location: QUEBEC },
    ];
    await expect(transliterateFeatures(twice)).rejects.toThrow(
      new RangeError("The list has N1 more than once"),
    );
    expect(transliterateSpy).not.toHaveBeenCalled();
  });

  it("rejects an unsupported targetLangs code", async () => {
    await expect(
      transliterateFeatures([{ feature: SAINT_JEROME, location: QUEBEC }], {
        targetLangs: ["xx" as Language],
      }),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

describe("createLocator", () => {
  const BASE_URL = "http://nominatim.test/";
  const reply = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });

  const fakeNominatim = (countryCode = "ca") => {
    const urls: string[] = [];
    const fetch: Fetch = async url => {
      urls.push(url);
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/reverse") {
        return searchParams.get("lat") === "0"
          ? reply({ error: "Unable to geocode" })
          : reply({ place_id: 7, category: "place", type: "town" });
      }
      if (pathname === "/details") {
        return reply({
          place_id: 7,
          country_code: countryCode,
          address: [
            { class: "place", type: "town", isaddress: true },
            {
              class: "boundary",
              type: "administrative",
              admin_level: 4,
              osm_type: "R",
              osm_id: 61549,
              isaddress: true,
            },
            {
              class: "boundary",
              type: "administrative",
              admin_level: 6,
              osm_type: "R",
              osm_id: 8000,
              isaddress: true,
            },
            { class: "place", type: "country", admin_level: 2, isaddress: true },
          ],
        });
      }
      if (pathname === "/lookup") {
        return reply(
          (searchParams.get("osm_ids") ?? "").split(",").map(id => ({
            osm_type: "relation",
            osm_id: Number(id.slice(1)),
            extratags: id === "R61549" ? { default_language: "fr" } : {},
          })),
        );
      }
      return { status: 404, text: async () => "not found" };
    };
    return { fetch, urls };
  };

  it("builds the chain nearest first, with each boundary's default_language, and the country code", async () => {
    const { fetch, urls } = fakeNominatim();
    const locate = createLocator({ nominatimUrl: BASE_URL, fetch });
    expect(await locate(45.78, -74.0)).toEqual({
      chain: [{ id: "R8000" }, { id: "R61549", defaultLanguage: "fr" }],
      countryCode: "ca",
    });
    expect(urls.map(url => new URL(url).pathname)).toEqual(["/reverse", "/details", "/lookup"]);
  });

  it("puts the country boundary last when findCountryBoundary finds it", async () => {
    const { fetch } = fakeNominatim();
    const found: CountryBoundary = { id: "R1428125", defaultLanguage: "en" };
    const findCountryBoundary = vi.fn(async () => found);
    const locate = createLocator({ nominatimUrl: BASE_URL, fetch, findCountryBoundary });
    const location = await locate(45.78, -74.0);
    await locate(45.79, -74.0);
    expect(location.chain.map(item => item.id)).toEqual(["R8000", "R61549", "R1428125"]);
    expect(location.chain[2]).toEqual(found);
    expect(findCountryBoundary).toHaveBeenCalledTimes(1);
    expect(findCountryBoundary).toHaveBeenCalledWith("ca");
  });

  it("gives an empty chain where Nominatim has no data, and plans from the feature's own tags", async () => {
    const locate = createLocator({ nominatimUrl: BASE_URL, fetch: fakeNominatim().fetch });
    const location = await locate(0, 0);
    expect(location).toEqual({ chain: [] });
    expect(planFeature(SAINT_JEROME, location).noPrimarySource).toBe(false);
  });

  it("feeds transliterateFeature directly", async () => {
    const locate = createLocator({ nominatimUrl: BASE_URL, fetch: fakeNominatim().fetch });
    const result = await transliterateFeature(SAINT_JEROME, await locate(45.78, -74.0), {
      targetLangs: ["fr"],
    });
    expect(result.added).toEqual({ "name:fr:x-translit": "Saint-Jérôme" });
  });

  it("stops at once when its signal is aborted", async () => {
    const locate = createLocator({ nominatimUrl: BASE_URL, fetch: fakeNominatim().fetch });
    const controller = new AbortController();
    controller.abort(new Error("stopped"));
    await expect(locate(45.78, -74.0, controller.signal)).rejects.toThrow("stopped");
  });

  it("fails at once with retryDelaysMs: [], without retrying", async () => {
    const warnings: string[] = [];
    let calls = 0;
    const fetch: Fetch = async () => {
      calls++;
      return { status: 503, text: async () => "busy" };
    };
    const locate = createLocator({
      nominatimUrl: BASE_URL,
      fetch,
      warn: line => warnings.push(line),
      retryDelaysMs: [],
    });
    await expect(locate(45.78, -74.0)).rejects.toBeInstanceOf(NominatimUnavailableError);
    expect(calls).toBe(1);
    expect(warnings).toEqual([]);
  });

  it("rejects with NominatimUnavailableError once its retries are used up", async () => {
    vi.useFakeTimers();
    try {
      const warnings: string[] = [];
      const fetch: Fetch = async () => ({ status: 503, text: async () => "busy" });
      const locate = createLocator({
        nominatimUrl: BASE_URL,
        fetch,
        warn: line => warnings.push(line),
      });
      const located = locate(45.78, -74.0);
      const settled = expect(located).rejects.toBeInstanceOf(NominatimUnavailableError);
      await vi.runAllTimersAsync();
      await settled;
      expect(warnings).toHaveLength(10);
    } finally {
      vi.useRealTimers();
    }
  });
});
