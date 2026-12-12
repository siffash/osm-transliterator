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

const POLYGONAL = `features.geom IS NOT NULL AND ST_GeometryType(features.geom) IN ('ST_Polygon', 'ST_MultiPolygon') AND NOT ST_IsEmpty(features.geom)`;

export const longitudeSpan = (geom: string): string => `(ST_XMax(${geom}) - ST_XMin(${geom}))`;

const unwrapPolygon = (western: boolean): string => `WITH vertices AS (
  SELECT path[1] AS ring, path[2] AS vertex, geom,
         ST_X(geom) - lag(ST_X(geom)) OVER (PARTITION BY path[1] ORDER BY path[2]) AS jump
  FROM ST_DumpPoints(part.geom)
), offsets AS (
  SELECT *, sum(CASE WHEN jump > 180 THEN -360 WHEN jump < -180 THEN 360 ELSE 0 END)
            OVER (PARTITION BY ring ORDER BY vertex) AS dx
  FROM vertices
), bounds AS (
  SELECT ring, min(x) AS west, max(x) AS east, (min(x) + max(x)) / 2 AS center
  FROM (SELECT ring, ST_X(geom) + dx AS x FROM offsets) AS longitudes
  GROUP BY ring
), ring_offsets AS (
  SELECT b.ring, 360 * round((shell.center - b.center) / 360)
                 + CASE WHEN ${western ? "shell.east > 180 THEN -360" : "shell.west < -180 THEN 360"} ELSE 0 END AS ring_dx
  FROM bounds AS b CROSS JOIN bounds AS shell WHERE shell.ring = 1
), aligned AS (
  SELECT ring, ST_MakeLine(ST_Translate(geom, dx + ring_dx, 0) ORDER BY vertex) AS line
  FROM offsets JOIN ring_offsets USING (ring) GROUP BY ring
), polygon_rings AS (
  SELECT array_agg(line ORDER BY ring) AS lines,
         bool_and(ST_NPoints(line) >= 4 AND ST_IsClosed(line)) AS can_make_polygon
  FROM aligned
)
SELECT CASE WHEN can_make_polygon THEN ST_MakePolygon(lines[1], lines[2:]) END FROM polygon_rings`;

const unwrappedPolygons = (geom: string, western = false): string => `(
  SELECT ST_CollectionExtract(ST_Collect(
    CASE WHEN ${longitudeSpan("unwrapped.geom")} < 360 AND ST_IsValid(unwrapped.geom)
         THEN unwrapped.geom ELSE ${western ? "NULL" : "part.geom"} END
  ), 3)
  FROM ST_Dump(${geom}) AS part
  CROSS JOIN LATERAL (
    SELECT CASE WHEN ${longitudeSpan("part.geom")} > 180 THEN (${unwrapPolygon(western)}) END AS geom
    OFFSET 0
  ) AS unwrapped
  ${western ? "WHERE ST_XMin(unwrapped.geom) <= -180" : ""}
)`;

export const locatorGeometry = (geom: string, wideNonPolygon = geom): string => `CASE
  WHEN ${longitudeSpan(geom)} > 180 THEN CASE
    WHEN ST_GeometryType(${geom}) IN ('ST_Polygon', 'ST_MultiPolygon') THEN ${unwrappedPolygons(geom)}
    ELSE ${wideNonPolygon} END
  ELSE ${geom} END`;

const indexGeometry = (geom: string): string => `LATERAL (
  SELECT normalized.geom, CASE WHEN ST_XMax(normalized.geom) > 180
         AND ST_GeometryType(${geom}) IN ('ST_Polygon', 'ST_MultiPolygon')
         THEN ${unwrappedPolygons(geom, true)} END AS west_geom
  FROM (SELECT ${locatorGeometry(geom)} AS geom OFFSET 0) AS normalized
) AS shapes`;

const COPY_ADMIN_SQL = `CREATE TEMP TABLE ${ADMIN_TABLE} AS
SELECT osm_type, osm_id, tags, geom, west_geom, level, polygonal,
       tags->>'default_language' AS default_language,
       CASE WHEN level = 2 AND ${ISO_CODE} ~ '^[a-z]{2}$' THEN ${ISO_CODE} END AS country_code,
       CASE WHEN polygonal THEN ST_Area(geom) END AS area
FROM (
  SELECT osm_type, osm_id, tags, shapes.geom, shapes.west_geom,
         ${LEVEL} AS level, ${POLYGONAL} AS polygonal
  FROM features CROSS JOIN ${indexGeometry("features.geom")}
  WHERE tags->>'boundary' = 'administrative'
  OFFSET 0
) AS admin`;

const INVALID_SQL = `SELECT osm_type || osm_id AS id
FROM ${ADMIN_TABLE}
WHERE level IS NOT NULL AND polygonal AND NOT ST_IsValid(geom)
ORDER BY osm_type, osm_id`;

export const BUILD_BOUNDARIES_SQL = `CREATE TEMP TABLE ${BOUNDARY_TABLE} AS
SELECT osm_type, osm_id, level, default_language, country_code, area,
       ST_Subdivide(indexed.geom, ${SUBDIVIDE_VERTICES}) AS geom
FROM ${ADMIN_TABLE} AS admin
CROSS JOIN LATERAL (VALUES (admin.geom), (admin.west_geom)) AS indexed(geom)
WHERE level IS NOT NULL AND polygonal AND ST_IsValid(admin.geom) AND indexed.geom IS NOT NULL`;

const INDEX_BOUNDARIES_SQL = `CREATE INDEX ON ${BOUNDARY_TABLE} USING gist (geom); ANALYZE ${BOUNDARY_TABLE}`;

const COUNTRIES_SQL = `SELECT DISTINCT ON (code) code, osm_id, tags->>'default_language' AS default_language
FROM ${ADMIN_TABLE},
     LATERAL (VALUES (upper(btrim(tags->>'ISO3166-1:alpha2'))), (upper(btrim(tags->>'ISO3166-1')))) AS c(code)
WHERE osm_type = 'R' AND level = 2 AND code <> ''
ORDER BY code, osm_id`;

const DROP_ADMIN_SQL = `DROP TABLE ${ADMIN_TABLE}`;

const HAS_GRID_SQL = `SELECT to_regclass('${SOURCE_GRID_TABLE}') IS NOT NULL AS present`;

const BUILD_GRID_SQL = `CREATE TEMP TABLE ${GRID_TABLE} AS
SELECT lower(btrim(country_code)) AS country_code, area, indexed.geom
FROM ${SOURCE_GRID_TABLE}
CROSS JOIN ${indexGeometry("geometry")}
CROSS JOIN LATERAL (VALUES (shapes.geom), (shapes.west_geom)) AS indexed(geom)
WHERE geometry IS NOT NULL AND lower(btrim(country_code)) ~ '^[a-z]{2}$' AND indexed.geom IS NOT NULL`;

const INDEX_GRID_SQL = `CREATE INDEX ON ${GRID_TABLE} USING gist (geom); ANALYZE ${GRID_TABLE}`;

const datelineExtent = (
  table: string,
): string => `(SELECT ST_Extent(geom)::geometry::text FROM ${table}
  WHERE geom && 'SRID=4326;LINESTRING(180 -90, 180 90)'::geometry)`;

const matchingRows = (table: string, predicate: string, extent: string): string => `(
  SELECT * FROM ${table} WHERE ${predicate}(geom, p.point)
  UNION ALL
  SELECT * FROM ${table}
  WHERE p.east_dateline && ${extent}::geometry AND ${predicate}(geom, p.east_dateline)
)`;

const GRID_COUNTRY = `(SELECT g.country_code FROM ${matchingRows(GRID_TABLE, "ST_Covers", "$4")} AS g
     ORDER BY g.area, g.country_code LIMIT 1)`;

export const buildLocateQuery = (hasGrid: boolean): string => `SELECT p.i,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
            'id', b.osm_type || b.osm_id,
            'level', b.level,
            'defaultLanguage', b.default_language,
            'countryCode', b.country_code)
          ORDER BY b.level DESC, b.area, b.osm_type, b.osm_id), '[]'::jsonb)
   FROM (SELECT DISTINCT osm_type, osm_id, level, default_language, country_code, area
         FROM ${matchingRows(BOUNDARY_TABLE, "ST_Intersects", "$3")} AS matches) AS b) AS boundaries,
  ${hasGrid ? GRID_COUNTRY : "NULL::text"} AS grid_country
FROM (
  SELECT u.i, ST_SetSRID(ST_MakePoint(c.lon, u.lat), 4326) AS point,
         CASE WHEN c.lon = -180 THEN ST_SetSRID(ST_MakePoint(180, u.lat), 4326) END AS east_dateline
  FROM unnest($1::float8[], $2::float8[]) WITH ORDINALITY AS u(lat, lon, i)
  CROSS JOIN LATERAL (
    SELECT CASE WHEN u.lon = 180 THEN -180 WHEN u.lon BETWEEN -180 AND 180 THEN u.lon END AS lon
  ) AS c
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
  type PreparedIndex = Prepared & { locateQuery: string; datelineExtents: (string | null)[] };
  let ready: Promise<PreparedIndex> | undefined;

  const build = async (): Promise<PreparedIndex> => {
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
    const tables = hasGrid ? [BOUNDARY_TABLE, GRID_TABLE] : [BOUNDARY_TABLE];
    const extents = await client.query(
      `SELECT ARRAY[${tables.map(datelineExtent).join(", ")}] AS extents`,
    );
    const { extents: datelineExtents } = extents.rows[0] as { extents: (string | null)[] };
    return { countries, invalid, locateQuery: buildLocateQuery(hasGrid), datelineExtents };
  };

  const prepared = (): Promise<PreparedIndex> => {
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
    const { countries, locateQuery, datelineExtents } = await prepared();
    if (points.length === 0) return [];
    let rows: LocateRow[];
    try {
      rows = (
        await client.query(locateQuery, [
          points.map(point => point.lat),
          points.map(point => point.lon),
          ...datelineExtents,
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
