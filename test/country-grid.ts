import { deflateRawSync } from "node:zlib";

type ZipFile = { name: string; data: Buffer; method?: 0 | 8 };

export const makeZip = (files: readonly ZipFile[]): Buffer => {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data, method = 8 } of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const stored = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, stored);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
};

export const POINT_HEX = "0101000020E6100000000000000000F03F0000000000000040";

export const gridSql = (rows: readonly string[], date = "2024-06-10"): string =>
  [
    "-- SPDX-License-Identifier:  ODbL-1.0",
    "--",
    `-- Simplified OSM country grid (data as of ${date})`,
    "",
    "CREATE TABLE public.country_osm_grid (",
    "    country_code character varying(2),",
    "    area double precision,",
    "    geometry public.geometry",
    ");",
    "",
    "COPY public.country_osm_grid (country_code, area, geometry) FROM stdin;",
    ...rows,
    "\\.",
    "",
    "CREATE INDEX idx_country_osm_grid_geometry ON country_osm_grid USING gist(geometry);",
    "",
  ].join("\n");
