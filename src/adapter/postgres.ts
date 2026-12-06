import pg from "pg";
import type { Feature, OsmType } from "../core/gap-analyzer";
import type { CountryBoundary } from "./nominatim";

export type FeaturePosition = { osmType: OsmType; osmId: number };

export type FeatureRow = Feature & { lat: number | null; lon: number | null };

export type PageQueryOptions = { includePoi: boolean; after?: FeaturePosition; limit: number };

export type ReadFeaturesOptions = {
  includePoi: boolean;
  after?: FeaturePosition;
  pageSize?: number;
};

export type PostgresAdapterOptions = { dbUrl: string };

export type PostgresAdapter = {
  pool: pg.Pool;
  readPage: (options: PageQueryOptions) => Promise<FeatureRow[]>;
  readFeatures: (options: ReadFeaturesOptions) => AsyncGenerator<FeatureRow>;
  findCountryBoundary: (countryCode: string) => Promise<CountryBoundary | undefined>;
  close: () => Promise<void>;
};

export const DEFAULT_PAGE_SIZE = 1000;

const DEFAULT_CLASS_KEYS = [
  "place",
  "natural",
  "highway",
  "waterway",
  "historic",
  "leisure",
  "man_made",
  "aeroway",
  "railway",
];

const POI_CLASS_KEYS = ["amenity", "shop", "tourism", "office", "craft", "healthcare"];

const sqlKeyArray = (keys: string[]): string => `ARRAY[${keys.map(key => `'${key}'`).join(", ")}]`;

const NAMED_CONDITION = `(tags ? 'name' OR EXISTS (SELECT 1 FROM jsonb_object_keys(tags) AS k WHERE k LIKE 'name:%'))`;

const classCondition = (includePoi: boolean): string =>
  [
    `tags ?| ${sqlKeyArray(DEFAULT_CLASS_KEYS)}`,
    `tags->>'boundary' = 'administrative'`,
    `(osm_type = 'R' AND tags->>'type' = 'waterway')`,
    ...(includePoi ? [`tags ?| ${sqlKeyArray(POI_CLASS_KEYS)}`] : []),
  ].join("\n         OR ");

const POINT_EXPRESSION = `CASE WHEN ST_IsValid(geom) THEN
             CASE
               WHEN ST_XMax(geom) - ST_XMin(geom) <= 180 THEN ST_PointOnSurface(geom)
               WHEN ST_XMax(ST_ShiftLongitude(geom)) - ST_XMin(ST_ShiftLongitude(geom)) <= 180
                    AND ST_IsValid(ST_ShiftLongitude(geom))
                 THEN ST_WrapX(ST_PointOnSurface(ST_ShiftLongitude(geom)), 180, -360)
               ELSE ST_PointOnSurface(geom)
             END
           END`;

const FIND_COUNTRY_BOUNDARY_SQL = `SELECT osm_id, tags->>'default_language' AS default_language
FROM features
WHERE osm_type = 'R'
  AND tags->>'boundary' = 'administrative'
  AND btrim(tags->>'admin_level') = '2'
  AND (upper(btrim(tags->>'ISO3166-1:alpha2')) = $1 OR upper(btrim(tags->>'ISO3166-1')) = $1)
ORDER BY osm_id
LIMIT 1`;

export const buildPageQuery = ({
  includePoi,
  after,
  limit,
}: PageQueryOptions): { text: string; values: (string | number)[] } => {
  const conditions = [NAMED_CONDITION, `(${classCondition(includePoi)})`];
  const values: (string | number)[] = [];
  if (after) {
    conditions.unshift(`(osm_type, osm_id) > ($1, $2)`);
    values.push(after.osmType, after.osmId);
  }
  values.push(limit);
  const text = `SELECT osm_type, osm_id, tags, ST_Y(point) AS lat, ST_X(point) AS lon
FROM (
  SELECT osm_type, osm_id, tags,
         ${POINT_EXPRESSION} AS point
  FROM features
  WHERE ${conditions.join("\n    AND ")}
  ORDER BY osm_type, osm_id
  LIMIT $${values.length}
) AS page
ORDER BY osm_type, osm_id`;
  return { text, values };
};

type PageRow = {
  osm_type: OsmType;
  osm_id: string;
  tags: Record<string, string>;
  lat: number | null;
  lon: number | null;
};

const toFeatureRow = (row: PageRow): FeatureRow => ({
  osmType: row.osm_type,
  osmId: Number(row.osm_id),
  tags: row.tags,
  lat: row.lat,
  lon: row.lon,
});

export const createPostgresAdapter = ({ dbUrl }: PostgresAdapterOptions): PostgresAdapter => {
  const pool = new pg.Pool({ connectionString: dbUrl });

  const readPage = async (options: PageQueryOptions): Promise<FeatureRow[]> => {
    const { rows } = await pool.query<PageRow>(buildPageQuery(options));
    return rows.map(toFeatureRow);
  };

  async function* readFeatures({
    includePoi,
    after,
    pageSize = DEFAULT_PAGE_SIZE,
  }: ReadFeaturesOptions): AsyncGenerator<FeatureRow> {
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new RangeError(`Page size must be a positive integer, got ${pageSize}`);
    }
    let position = after;
    for (;;) {
      const rows = await readPage({ includePoi, after: position, limit: pageSize });
      yield* rows;
      if (rows.length < pageSize) return;
      const last = rows[rows.length - 1];
      position = { osmType: last.osmType, osmId: last.osmId };
    }
  }

  const findCountryBoundary = async (countryCode: string): Promise<CountryBoundary | undefined> => {
    const { rows } = await pool.query<{ osm_id: string; default_language: string | null }>(
      FIND_COUNTRY_BOUNDARY_SQL,
      [countryCode.trim().toUpperCase()],
    );
    if (rows.length === 0) return undefined;
    const { osm_id, default_language } = rows[0];
    const id = `R${Number(osm_id)}`;
    return default_language === null ? { id } : { id, defaultLanguage: default_language };
  };

  const close = (): Promise<void> => pool.end();

  return { pool, readPage, readFeatures, findCountryBoundary, close };
};
