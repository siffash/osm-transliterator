import type { BoundaryChainItem } from "../core/boundary-index";
import type { FeatureLocation } from "../index";

export type LocatorClient = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
};

export type Point = { lat: number; lon: number };

export type Located = { location: FeatureLocation; withoutCountry: boolean };

export type CountryBoundary = { id: string; defaultLanguage?: string };

export type FoundBoundary = {
  id: string;
  level: number;
  defaultLanguage?: string;
  countryCode?: string;
};

export type Prepared = { countries: Map<string, CountryBoundary>; invalid: string[] };

export type BoundaryLocator = {
  prepare: () => Promise<Prepared>;
  locate: (points: readonly Point[]) => Promise<Located[]>;
};

const ADMIN_TABLE = "osm_transliterator_admin";
const BOUNDARY_TABLE = "osm_transliterator_boundaries";
const GRID_TABLE = "osm_transliterator_country_grid";
const SOURCE_GRID_TABLE = "country_osm_grid";

const SUBDIVIDE_VERTICES = 256;

const LEVEL = `CASE WHEN btrim(tags->>'admin_level') ~ '^-?[0-9]+(\\.[0-9]+)?$'
            THEN btrim(tags->>'admin_level')::numeric END`;

const ISO_CODE = `lower(coalesce(nullif(btrim(tags->>'ISO3166-1:alpha2'), ''), nullif(btrim(tags->>'ISO3166-1'), '')))`;

const DROP_TABLES_SQL = `DROP TABLE IF EXISTS pg_temp.${ADMIN_TABLE}, pg_temp.${BOUNDARY_TABLE}, pg_temp.${GRID_TABLE}`;

const POLYGONAL = `geom IS NOT NULL AND ST_GeometryType(geom) IN ('ST_Polygon', 'ST_MultiPolygon') AND NOT ST_IsEmpty(geom)`;

const COPY_ADMIN_SQL = `CREATE TEMP TABLE ${ADMIN_TABLE} AS
SELECT osm_type, osm_id, tags, geom, level, polygonal,
       tags->>'default_language' AS default_language,
       CASE WHEN level = 2 AND ${ISO_CODE} ~ '^[a-z]{2}$' THEN ${ISO_CODE} END AS country_code,
       CASE WHEN polygonal THEN ST_Area(geom) END AS area
FROM (
  SELECT osm_type, osm_id, tags, geom, ${LEVEL} AS level, ${POLYGONAL} AS polygonal
  FROM features
  WHERE tags->>'boundary' = 'administrative'
) AS admin`;

const INVALID_SQL = `SELECT osm_type || osm_id AS id
FROM ${ADMIN_TABLE}
WHERE level IS NOT NULL AND polygonal AND NOT ST_IsValid(geom)
ORDER BY osm_type, osm_id`;

export const BUILD_BOUNDARIES_SQL = `CREATE TEMP TABLE ${BOUNDARY_TABLE} AS
SELECT osm_type, osm_id, level, default_language, country_code, area,
       ST_Subdivide(geom, ${SUBDIVIDE_VERTICES}) AS geom
FROM ${ADMIN_TABLE}
WHERE level IS NOT NULL AND polygonal AND ST_IsValid(geom)`;

const INDEX_BOUNDARIES_SQL = `CREATE INDEX ON ${BOUNDARY_TABLE} USING gist (geom); ANALYZE ${BOUNDARY_TABLE}`;

const COUNTRIES_SQL = `SELECT DISTINCT ON (code) code, osm_id, tags->>'default_language' AS default_language
FROM ${ADMIN_TABLE},
     LATERAL (VALUES (upper(btrim(tags->>'ISO3166-1:alpha2'))), (upper(btrim(tags->>'ISO3166-1')))) AS c(code)
WHERE osm_type = 'R' AND level = 2 AND code <> ''
ORDER BY code, osm_id`;

const DROP_ADMIN_SQL = `DROP TABLE ${ADMIN_TABLE}`;

const HAS_GRID_SQL = `SELECT to_regclass('${SOURCE_GRID_TABLE}') IS NOT NULL AS present`;

const BUILD_GRID_SQL = `CREATE TEMP TABLE ${GRID_TABLE} AS
SELECT lower(btrim(country_code)) AS country_code, area, geometry AS geom
FROM ${SOURCE_GRID_TABLE}
WHERE geometry IS NOT NULL AND lower(btrim(country_code)) ~ '^[a-z]{2}$'`;

const INDEX_GRID_SQL = `CREATE INDEX ON ${GRID_TABLE} USING gist (geom); ANALYZE ${GRID_TABLE}`;

const GRID_COUNTRY = `(SELECT g.country_code FROM ${GRID_TABLE} AS g
     WHERE ST_Covers(g.geom, p.point)
     ORDER BY g.area, g.country_code LIMIT 1)`;

export const buildLocateQuery = (hasGrid: boolean): string => `SELECT p.i,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'id', b.osm_type || b.osm_id,
            'level', b.level,
            'defaultLanguage', b.default_language,
            'countryCode', b.country_code)
          ORDER BY b.level DESC, b.area, b.osm_type, b.osm_id), '[]'::jsonb)
   FROM (SELECT DISTINCT osm_type, osm_id, level, default_language, country_code, area
         FROM ${BOUNDARY_TABLE}
         WHERE ST_Intersects(geom, p.point)) AS b) AS boundaries,
  ${hasGrid ? GRID_COUNTRY : "NULL::text"} AS grid_country
FROM (
  SELECT u.i, ST_SetSRID(ST_MakePoint(u.lon, u.lat), 4326) AS point
  FROM unnest($1::float8[], $2::float8[]) WITH ORDINALITY AS u(lat, lon, i)
) AS p
ORDER BY p.i`;

type BoundaryJson = {
  id: string;
  level: number;
  defaultLanguage: string | null;
  countryCode: string | null;
};

type LocateRow = { i: string; boundaries: BoundaryJson[]; grid_country: string | null };

type CountryRow = { code: string; osm_id: string; default_language: string | null };

export const buildLocation = (
  boundaries: readonly FoundBoundary[],
  gridCountry: string | undefined,
  countries: ReadonlyMap<string, CountryBoundary>,
): Located => {
  const chain: BoundaryChainItem[] = boundaries.map(({ id, defaultLanguage }) =>
    defaultLanguage === undefined ? { id } : { id, defaultLanguage },
  );
  const countryCode =
    boundaries.find(boundary => boundary.countryCode !== undefined)?.countryCode ?? gridCountry;
  let withoutCountry = false;
  if (!boundaries.some(boundary => boundary.level === 2)) {
    const country =
      countryCode === undefined ? undefined : countries.get(countryCode.toUpperCase());
    if (country === undefined) withoutCountry = true;
    else chain.push(country.defaultLanguage === undefined ? { id: country.id } : { ...country });
  }
  const location: FeatureLocation = countryCode === undefined ? { chain } : { chain, countryCode };
  return { location, withoutCountry };
};

const toFoundBoundary = ({ id, level, defaultLanguage, countryCode }: BoundaryJson) => {
  const found: FoundBoundary = { id, level: Number(level) };
  if (defaultLanguage !== null) found.defaultLanguage = defaultLanguage;
  if (countryCode !== null) found.countryCode = countryCode;
  return found;
};

const isOwnTableMissing = (error: unknown): boolean =>
  error instanceof Error &&
  (error as { code?: unknown }).code === "42P01" &&
  error.message.includes("osm_transliterator_");

const oneConnectionNeeded = (error: unknown): unknown =>
  isOwnTableMissing(error)
    ? new Error(
        "The boundary index is missing on this connection: it is a temporary table, which only the " +
          "connection that built it can see. Give the locator one connection (such as a pg Client), not a pool.",
        { cause: error },
      )
    : error;

export const createBoundaryLocator = (client: LocatorClient): BoundaryLocator => {
  let ready: Promise<Prepared & { hasGrid: boolean }> | undefined;

  const build = async (): Promise<Prepared & { hasGrid: boolean }> => {
    await client.query(DROP_TABLES_SQL);
    await client.query(COPY_ADMIN_SQL);
    const invalid = (await client.query(INVALID_SQL)).rows.map(row => (row as { id: string }).id);
    await client.query(BUILD_BOUNDARIES_SQL);
    await client.query(INDEX_BOUNDARIES_SQL);
    const countries = new Map<string, CountryBoundary>();
    for (const row of (await client.query(COUNTRIES_SQL)).rows as CountryRow[]) {
      const id = `R${Number(row.osm_id)}`;
      countries.set(
        row.code,
        row.default_language === null ? { id } : { id, defaultLanguage: row.default_language },
      );
    }
    await client.query(DROP_ADMIN_SQL);
    const { rows } = await client.query(HAS_GRID_SQL);
    const hasGrid = (rows[0] as { present: boolean }).present;
    if (hasGrid) {
      await client.query(BUILD_GRID_SQL);
      await client.query(INDEX_GRID_SQL);
    }
    return { countries, invalid, hasGrid };
  };

  const prepared = (): Promise<Prepared & { hasGrid: boolean }> => {
    if (ready === undefined) {
      const started = build().catch((error: unknown) => {
        throw oneConnectionNeeded(error);
      });
      ready = started;
      started.catch(() => {
        if (ready === started) ready = undefined;
      });
    }
    return ready;
  };

  const prepare = async (): Promise<Prepared> => {
    const { countries, invalid } = await prepared();
    return { countries, invalid };
  };

  const locate = async (points: readonly Point[]): Promise<Located[]> => {
    const { countries, hasGrid } = await prepared();
    if (points.length === 0) return [];
    let rows: LocateRow[];
    try {
      rows = (
        await client.query(buildLocateQuery(hasGrid), [
          points.map(point => point.lat),
          points.map(point => point.lon),
        ])
      ).rows as LocateRow[];
    } catch (error) {
      throw oneConnectionNeeded(error);
    }
    return rows.map(row =>
      buildLocation(row.boundaries.map(toFoundBoundary), row.grid_country ?? undefined, countries),
    );
  };

  return { prepare, locate };
};
