import { readFileSync } from "node:fs";

export const FIXTURE_NAMES = [
  "aoraki",
  "copies",
  "en-accented-only",
  "fr-fr-and-fr-ca",
  "hr-mixed",
  "hu-sr-cyrillic",
  "hu-sr-latin",
  "montreal",
  "russian-town",
  "sr-bare-cyrillic",
  "sr-cyrl-and-latn",
  "sr-cyrl-only",
  "zh-mistagged-latin",
] as const;

export type FixtureName = (typeof FIXTURE_NAMES)[number];

export type FixtureFeature = {
  osmType: "N" | "W" | "R";
  osmId: number;
  tags: Record<string, string>;
};

export type FixtureChainItem = { id: string; defaultLanguage?: string };

export type FixtureLocation = { chain: FixtureChainItem[]; countryCode?: string };

export type Fixture = {
  fixture: FixtureName;
  covers: string;
  provenance: { status: "verified" | "derived" | "constructed" } & Record<string, unknown>;
  feature: FixtureFeature;
  location: FixtureLocation;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasOnlyKeys = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every(key => allowed.includes(key));

export function loadFixture(name: FixtureName): Fixture {
  const fail = (what: string): never => {
    throw new Error(`fixture ${name}: ${what}`);
  };
  const raw: unknown = JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"),
  );
  if (!isRecord(raw)) return fail("not a JSON object");
  if (raw.fixture !== name) fail(`"fixture" is ${JSON.stringify(raw.fixture)}`);
  if (typeof raw.covers !== "string" || !raw.covers.trim()) fail('"covers" is missing');

  const { provenance, feature, location } = raw;
  if (
    !isRecord(provenance) ||
    !["verified", "derived", "constructed"].includes(provenance.status as string)
  )
    fail('"provenance.status" is not verified, derived or constructed');

  if (!isRecord(feature) || !hasOnlyKeys(feature, ["osmType", "osmId", "tags"]))
    return fail('"feature" is not { osmType, osmId, tags }');
  if (!["N", "W", "R"].includes(feature.osmType as string))
    fail('"feature.osmType" is not N, W or R');
  if (!Number.isSafeInteger(feature.osmId)) fail('"feature.osmId" is not an integer');
  if (!isRecord(feature.tags) || !Object.values(feature.tags).every(v => typeof v === "string"))
    fail('"feature.tags" is not an object of strings');

  if (!isRecord(location) || !hasOnlyKeys(location, ["chain", "countryCode"]))
    return fail('"location" is not { chain, countryCode? }');
  if (location.countryCode !== undefined && typeof location.countryCode !== "string")
    fail('"location.countryCode" is not a string');
  if (!Array.isArray(location.chain)) return fail('"location.chain" is not an array');
  for (const item of location.chain) {
    if (
      !isRecord(item) ||
      !hasOnlyKeys(item, ["id", "defaultLanguage"]) ||
      typeof item.id !== "string" ||
      !/^[NWR]-?\d+$/.test(item.id) ||
      (item.defaultLanguage !== undefined && typeof item.defaultLanguage !== "string")
    )
      fail(`chain item ${JSON.stringify(item)} is not { id, defaultLanguage? }`);
  }

  return raw as Fixture;
}

export const loadAllFixtures = (): Fixture[] => FIXTURE_NAMES.map(loadFixture);
