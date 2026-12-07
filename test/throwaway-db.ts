import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const SETUP_SQL = readFileSync(fileURLToPath(new URL("./setup.sql", import.meta.url)), "utf8");

export const SETUP_DATA_DATE = "2026-12-04T21:19:52Z";

export const NOMINATIM_SETUP_DATA_DATE = "2026-12-04T21:19:52+00:00";

export type OsmType = "N" | "W" | "R";

export type SeedFeature = {
  osmType: OsmType;
  osmId: number;
  tags: Record<string, string>;
  point?: { lat: number; lon: number };
};

export type ThrowawayDatabase = { name: string; url: string; client: pg.Client };

export type ThrowawayDatabases = {
  create: (suffix: string) => Promise<ThrowawayDatabase>;
  dropAll: () => Promise<void>;
};

export const throwawayDatabases = (prefix: string): ThrowawayDatabases => {
  const runId = `${process.pid}_${Date.now()}`;
  const created: string[] = [];
  const clients: pg.Client[] = [];
  let admin: pg.Client | undefined;

  const create = async (suffix: string): Promise<ThrowawayDatabase> => {
    if (!admin) {
      admin = new pg.Client({ database: "postgres" });
      await admin.connect();
    }
    const name = `${prefix}_${suffix}_${runId}`;
    await admin.query(`CREATE DATABASE ${name}`);
    created.push(name);
    const client = new pg.Client({ database: name });
    await client.connect();
    clients.push(client);
    await client.query(SETUP_SQL);
    return { name, url: `postgresql://localhost/${name}`, client };
  };

  const dropAll = async (): Promise<void> => {
    for (const client of clients) await client.end().catch(() => undefined);
    for (const name of created) {
      await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
    await admin?.end();
  };

  return { create, dropAll };
};

export const insertFeatures = async (client: pg.Client, features: SeedFeature[]) => {
  for (const { osmType, osmId, tags, point } of features) {
    await client.query(
      `INSERT INTO features (osm_type, osm_id, tags, geom)
       VALUES ($1, $2, $3, CASE WHEN $4::float8 IS NULL THEN NULL
                                ELSE ST_SetSRID(ST_MakePoint($5::float8, $4::float8), 4326) END)`,
      [osmType, osmId, tags, point?.lat ?? null, point?.lon ?? null],
    );
  }
};

export const resetDatabase = async (client: pg.Client) => {
  await client.query(
    "DROP TABLE IF EXISTS features, osm2pgsql_properties, osm_transliterator_checkpoint",
  );
  await client.query(SETUP_SQL);
};

export const featuresTableOid = async (client: pg.Client): Promise<number> => {
  const { rows } = await client.query<{ oid: string }>(`SELECT 'features'::regclass::oid AS oid`);
  return Number(rows[0].oid);
};

export const readAllTags = async (
  client: pg.Client,
): Promise<Record<string, Record<string, string>>> => {
  const { rows } = await client.query<{
    osm_type: OsmType;
    osm_id: string;
    tags: Record<string, string>;
  }>(`SELECT osm_type, osm_id, tags FROM features ORDER BY osm_type, osm_id`);
  return Object.fromEntries(rows.map(row => [`${row.osm_type}${Number(row.osm_id)}`, row.tags]));
};

export const checkpointTableExists = async (client: pg.Client): Promise<boolean> => {
  const { rows } = await client.query<{ name: string | null }>(
    `SELECT to_regclass('osm_transliterator_checkpoint')::text AS name`,
  );
  return rows[0].name !== null;
};

export const readCheckpointRows = async (client: pg.Client) => {
  if (!(await checkpointTableExists(client))) return [];
  const { rows } = await client.query<{
    osm_type: OsmType;
    osm_id: string;
    flags: unknown;
  }>(`SELECT osm_type, osm_id, flags FROM osm_transliterator_checkpoint`);
  return rows.map(row => ({
    position: `${row.osm_type}${Number(row.osm_id)}`,
    flags: row.flags,
  }));
};
