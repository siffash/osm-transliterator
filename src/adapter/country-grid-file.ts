import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gunzipSync, inflateRawSync } from "node:zlib";

export const GRID_PACKAGE = "nominatim-db 5.3.3";

export const GRID_WHEEL_URL =
  "https://files.pythonhosted.org/packages/6d/45/baadf61a81628aa78d8a7e0fcf68a565fd69e082128877f8c1152817cda4/nominatim_db-5.3.3-py3-none-any.whl";

export const GRID_WHEEL_SHA256 = "6ecfeaf9c68eeec9aac18c61b8d4a1972dfc096589013612891a857cbaf56781";

export const GRID_WHEEL_SIZE = 15_279_927;

export const GRID_ENTRY = "nominatim_db/resources/country_osm_grid.sql.gz";

export type GridRow = { countryCode: string | null; area: number | null; geometry: string | null };

export type CountryGrid = { dataDate: string; rows: GridRow[] };

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;
const ZIP64_MARKER = 0xffffffff;

const findEndOfCentralDirectory = (zip: Buffer): number => {
  for (let offset = zip.length - 22; offset >= Math.max(0, zip.length - 65_557); offset--) {
    if (zip.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) return offset;
  }
  throw new Error("Not a zip file: no end of central directory");
};

export const readZipEntry = (zip: Buffer, name: string): Buffer => {
  const end = findEndOfCentralDirectory(zip);
  const entries = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  for (let index = 0; index < entries; index++) {
    if (zip.readUInt32LE(offset) !== CENTRAL_DIRECTORY_ENTRY) {
      throw new Error("Broken zip file: bad central directory entry");
    }
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const entryName = zip.toString("utf8", offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    if (entryName !== name) continue;
    if (compressedSize === ZIP64_MARKER || localOffset === ZIP64_MARKER) {
      throw new Error(`Zip entry ${name} uses zip64, which is not supported`);
    }
    if (zip.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) {
      throw new Error(`Broken zip file: bad local header for ${name}`);
    }
    const dataStart =
      localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const data = zip.subarray(dataStart, dataStart + compressedSize);
    if (method === STORED) return Buffer.from(data);
    if (method === DEFLATED) return inflateRawSync(data);
    throw new Error(`Zip entry ${name} uses compression method ${method}, which is not supported`);
  }
  throw new Error(`The zip file has no ${name}`);
};

const DATA_DATE_PATTERN = /^-- Simplified OSM country grid \(data as of (\d{4}-\d{2}-\d{2})\)$/m;
const COPY_LINE = "COPY public.country_osm_grid (country_code, area, geometry) FROM stdin;";
const NULL_FIELD = "\\N";

const fieldOf = (text: string): string | null => (text === NULL_FIELD ? null : text);

export const parseCountryGrid = (sql: string): CountryGrid => {
  const dataDate = DATA_DATE_PATTERN.exec(sql)?.[1];
  if (dataDate === undefined) throw new Error("The country grid file has no data date header");
  const lines = sql.split("\n");
  const copy = lines.indexOf(COPY_LINE);
  if (copy === -1) throw new Error("The country grid file has no COPY of country_osm_grid");
  const rows: GridRow[] = [];
  for (let index = copy + 1; ; index++) {
    if (index >= lines.length) throw new Error("The country grid file ends inside its COPY data");
    const line = lines[index];
    if (line === "\\.") break;
    const fields = line.split("\t");
    if (fields.length !== 3) {
      throw new Error(
        `Line ${index + 1} of the country grid file has ${fields.length} fields, not 3`,
      );
    }
    const [countryCode, area, geometry] = fields.map(fieldOf);
    const areaNumber = area === null ? null : Number(area);
    if (areaNumber !== null && !Number.isFinite(areaNumber)) {
      throw new Error(`Line ${index + 1} of the country grid file has a bad area: ${area}`);
    }
    if (geometry !== null && !/^[0-9A-Fa-f]+$/.test(geometry)) {
      throw new Error(`Line ${index + 1} of the country grid file has a bad geometry`);
    }
    rows.push({ countryCode, area: areaNumber, geometry });
  }
  return { dataDate, rows };
};

export const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

export const readCountryGrid = (wheel: Buffer, expectedSha256 = GRID_WHEEL_SHA256): CountryGrid => {
  const actual = sha256(wheel);
  if (actual !== expectedSha256) {
    throw new Error(
      `The file is not the ${GRID_PACKAGE} wheel: its SHA-256 is ${actual}, expected ${expectedSha256}`,
    );
  }
  return parseCountryGrid(gunzipSync(readZipEntry(wheel, GRID_ENTRY)).toString("utf8"));
};

const reasonOf = (error: unknown): string => {
  const cause = error instanceof Error ? error.cause : undefined;
  const inner = cause instanceof Error ? cause : error;
  if (!(inner instanceof Error)) return String(inner);
  const code = (inner as { code?: unknown }).code;
  return typeof code === "string" && !inner.message.includes(code)
    ? `${inner.message} (${code})`
    : inner.message;
};

export class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.name = "HttpStatusError";
    this.status = status;
  }

  get temporary(): boolean {
    return this.status >= 500 || this.status === 429;
  }
}

export type FetchLike = (url: string, init: { signal?: AbortSignal }) => Promise<Response>;

export const downloadWheel = async (
  fetchFn: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<Buffer> => {
  try {
    const response = await fetchFn(GRID_WHEEL_URL, { signal });
    if (!response.ok) throw new HttpStatusError(response.status);
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Downloading ${GRID_WHEEL_URL} failed: ${reasonOf(error)}`, { cause: error });
  }
};

export const readWheelFile = (path: string): Promise<Buffer> => readFile(path);
