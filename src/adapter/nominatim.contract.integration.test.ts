import { beforeAll, describe, expect, it } from "vitest";
import { createNominatimAdapter, type Fetch } from "./nominatim";

const NOMINATIM_URL = process.env.NOMINATIM_URL?.replace(/\/+$/, "");
if (!NOMINATIM_URL) throw new Error("Set NOMINATIM_URL to the Task 10 Nominatim instance");

const MONTREAL = { lat: 45.5017, lon: -73.5673 };
const OPEN_WATER = { lat: 30, lon: -40 };
const QUEBEC_OSM_ID = 61549;

type Json = Record<string, any>;

const get = async (pathAndQuery: string): Promise<{ status: number; text: string }> => {
  const response = await fetch(`${NOMINATIM_URL}${pathAndQuery}`);
  return { status: response.status, text: await response.text() };
};

const getJson = async (pathAndQuery: string): Promise<Json> => {
  const { status, text } = await get(pathAndQuery);
  expect(status).toBe(200);
  return JSON.parse(text);
};

const isAdministrative = (entry: Json) =>
  entry.class === "boundary" && entry.type === "administrative";

describe("Nominatim contract", () => {
  let montrealReverse: Json;
  let montrealDetails: Json;

  beforeAll(async () => {
    const status = await getJson("/status?format=json");
    console.log(
      `Nominatim version: ${status.software_version} (database ${status.database_version})`,
    );
    montrealReverse = await getJson(
      `/reverse?lat=${MONTREAL.lat}&lon=${MONTREAL.lon}&zoom=15&layer=address&format=jsonv2`,
    );
    montrealDetails = await getJson(
      `/details?place_id=${montrealReverse.place_id}&addressdetails=1&format=json`,
    );
  });

  it("answers /reverse in open water with HTTP 200 and the exact no-data error", async () => {
    const { status, text } = await get(
      `/reverse?lat=${OPEN_WATER.lat}&lon=${OPEN_WATER.lon}&zoom=15&layer=address&format=jsonv2`,
    );
    console.log(`open water /reverse: HTTP ${status} ${text}`);
    expect(status).toBe(200);
    expect(JSON.parse(text).error).toBe("Unable to geocode");
  });

  it("answers /reverse with a non-numeric latitude with an error object, which the adapter reports", async () => {
    const { status, text } = await get(
      "/reverse?lat=abc&lon=0&zoom=15&layer=address&format=jsonv2",
    );
    console.log(`lat=abc /reverse: HTTP ${status} ${text}`);
    const error = JSON.parse(text).error;
    expect(error).toBeTypeOf("object");
    expect(error).not.toBeNull();
    expect(error).toHaveProperty("code");
    expect(error).toHaveProperty("message");

    const replaceLatitude: Fetch = (url, init) =>
      fetch(
        new URL(url).pathname.endsWith("/reverse") ? url.replace(/([?&]lat=)[^&]*/, "$1abc") : url,
        init,
      );
    const adapter = createNominatimAdapter({
      nominatimUrl: NOMINATIM_URL,
      findCountryBoundary: async () => undefined,
      fetch: replaceLatitude,
    });
    const failure = adapter.locate(MONTREAL.lat, MONTREAL.lon);
    await expect(failure).rejects.toThrow(/^Nominatim GET .*\/reverse\?/);
    await expect(failure).rejects.toThrow(`error code ${error.code}: ${error.message}`);
  });

  it("answers /reverse at zoom 15 with an area or a place inside one", async () => {
    const { category, type, name, place_rank, place_id } = montrealReverse;
    console.log("zoom=15 /reverse:", { category, type, name, place_rank });
    expect(place_rank).toBeLessThanOrEqual(25);
    expect(place_id).toBeDefined();

    const plain = await getJson(`/reverse?lat=${MONTREAL.lat}&lon=${MONTREAL.lon}&format=jsonv2`);
    console.log("default /reverse, for comparison:", {
      category: plain.category,
      type: plain.type,
      name: plain.name,
      place_rank: plain.place_rank,
    });
  });

  it("answers /details with the address list the adapter reads", async () => {
    const reply = montrealDetails;
    const address: Json[] = reply.address;
    expect(Array.isArray(address)).toBe(true);

    for (const entry of address) {
      expect(entry).toHaveProperty("class");
      expect(entry).toHaveProperty("type");
      expect(entry).toHaveProperty("rank_address");
      expect(typeof entry.isaddress).toBe("boolean");
    }
    const unselected = address.filter(entry => !entry.isaddress);
    console.log(
      "entries with isaddress false:",
      unselected.map(entry => `${entry.class}/${entry.type} ${entry.localname}`),
    );

    const administrativeEntries = address.filter(isAdministrative);
    for (const entry of administrativeEntries) {
      console.log(
        `administrative: admin_level ${entry.admin_level}, ${entry.osm_type} ${entry.osm_id}, ${entry.localname}, isaddress ${entry.isaddress}`,
      );
      expect(typeof entry.admin_level).toBe("number");
      if (entry.admin_level > 2) {
        expect(entry.osm_type).toBeDefined();
        expect(entry.osm_id).toBeDefined();
      }
    }
    expect(administrativeEntries.map(entry => entry.osm_id)).toContain(QUEBEC_OSM_ID);
    console.log("osm_type spellings in /details:", [
      ...new Set(administrativeEntries.map(entry => entry.osm_type)),
    ]);

    expect(typeof reply.country_code).toBe("string");
    expect(reply.country_code.trim()).not.toBe("");
    console.log(`top-level country_code: ${reply.country_code}`);

    const countryEntries = address.filter(
      entry =>
        (entry.class === "place" && entry.type === "country") ||
        (isAdministrative(entry) && Number(entry.admin_level) === 2),
    );
    console.log(
      "country in the address list:",
      countryEntries.map(
        entry =>
          `${entry.class}/${entry.type} ${entry.localname}, admin_level ${entry.admin_level ?? "none"}, ID ${entry.osm_id === undefined ? "none" : `${entry.osm_type}${entry.osm_id}`}`,
      ),
    );
  });

  it("builds N/W/R chain ids from the /details entries", async () => {
    const adapter = createNominatimAdapter({
      nominatimUrl: NOMINATIM_URL,
      findCountryBoundary: async () => undefined,
    });
    const { location } = await adapter.locate(MONTREAL.lat, MONTREAL.lon);
    const expectedIds = (montrealDetails.address as Json[])
      .filter(entry => isAdministrative(entry) && entry.isaddress && entry.osm_id !== undefined)
      .sort((a, b) => Number(b.admin_level) - Number(a.admin_level))
      .map(entry => `${String(entry.osm_type).charAt(0).toUpperCase()}${entry.osm_id}`);
    expect(location.chain.map(item => item.id)).toEqual(expectedIds);
    for (const item of location.chain) expect(item.id).toMatch(/^[NWR]\d+$/);
    expect(location.chain.map(item => item.id)).toContain(`R${QUEBEC_OSM_ID}`);
  });

  it("answers /lookup with Quebec's default_language in extratags", async () => {
    const reply = await getJson(`/lookup?osm_ids=R${QUEBEC_OSM_ID}&extratags=1&format=jsonv2`);
    expect(Array.isArray(reply)).toBe(true);
    expect(reply).toHaveLength(1);
    const [quebec] = reply as unknown as Json[];
    console.log(`/lookup osm_type spelling: ${quebec.osm_type}, osm_id ${quebec.osm_id}`);
    expect(quebec.osm_type).toBeDefined();
    expect(quebec.osm_id).toBe(QUEBEC_OSM_ID);
    expect(quebec.extratags.default_language).toBe("fr");
  });
});
