import type { Feature, OsmType } from "../core/gap-analyzer";
import { mergeNames, type TagList } from "../core/name-export";

export type OplMergeStats = {
  objects: number;
  changed: number;
  added: number;
  plain: number;
  newestTimestamp?: string;
  lastType?: OsmType;
};

export type OplMergeOptions = {
  features: AsyncIterator<Feature>;
  locationsOnWays?: boolean;
  beforeEnd?: () => Promise<void>;
};

export type OplMerge = {
  stats: OplMergeStats;
  transform: (source: AsyncIterable<Buffer>) => AsyncGenerator<Buffer>;
};

const isUnescaped = (code: number): boolean =>
  (code >= 0x21 && code <= 0x24) ||
  (code >= 0x26 && code <= 0x2b) ||
  (code >= 0x2d && code <= 0x3c) ||
  (code >= 0x3e && code <= 0x3f) ||
  (code >= 0x41 && code <= 0x7e) ||
  (code >= 0xa1 && code <= 0xac) ||
  (code >= 0xae && code <= 0x5ff);

const hexOf = (code: number): string =>
  code.toString(16).padStart(code > 0xffff ? 0 : code > 0xff ? 4 : 2, "0");

export const encodeOplText = (text: string): string => {
  let encoded = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    encoded += isUnescaped(code) ? char : `%${hexOf(code)}%`;
  }
  return encoded;
};

export const decodeOplText = (text: string): string => {
  if (!text.includes("%")) return text;
  let decoded = "";
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("%", index);
    if (start === -1) {
      decoded += text.slice(index);
      break;
    }
    const end = text.indexOf("%", start + 1);
    const hex = end === -1 ? "" : text.slice(start + 1, end);
    if (!/^[0-9a-fA-F]{1,6}$/.test(hex) || Number.parseInt(hex, 16) > 0x10ffff) {
      throw new Error(`Malformed OPL escape in ${JSON.stringify(text)}`);
    }
    decoded += text.slice(index, start) + String.fromCodePoint(Number.parseInt(hex, 16));
    index = end + 1;
  }
  return decoded;
};

export const parseOplTags = (field: string): TagList => {
  if (field === "") return [];
  return field.split(",").map(pair => {
    const parts = pair.split("=");
    if (parts.length !== 2) throw new Error(`Malformed OPL tag ${JSON.stringify(pair)}`);
    return [decodeOplText(parts[0]), decodeOplText(parts[1])];
  });
};

export const formatOplTags = (tags: TagList): string =>
  tags.map(([key, value]) => `${encodeOplText(key)}=${encodeOplText(value)}`).join(",");

const TYPE_BY_BYTE = new Map<number, OsmType>([
  [0x6e, "N"],
  [0x77, "W"],
  [0x72, "R"],
]);

const TYPE_RANK: Record<OsmType, number> = { N: 0, W: 1, R: 2 };

const NEWLINE = 0x0a;
const SPACE = 0x20;
const TIMESTAMP_LENGTH = 20;

export const ADVICE =
  "Export from the same .osm.pbf file that osm2pgsql imported into this database, " +
  "after the run that wrote the names.";

export const CHANGED_FEATURES_ADVICE =
  "features may have been changed since its import by something other than " +
  "osm-transliterator; if so, re-import it and run osm-transliterator again.";

export class FileMismatchError extends Error {
  constructor(message: string, { featuresChanged = false }: { featuresChanged?: boolean } = {}) {
    super(`${message}\n${ADVICE}${featuresChanged ? ` ${CHANGED_FEATURES_ADVICE}` : ""}`);
    this.name = "FileMismatchError";
  }
}

const label = (osmType: OsmType, osmId: number): string => `${osmType}${osmId}`;

type Position = { rank: number; id: number };

const comparePositions = (a: Position, b: Position): number => a.rank - b.rank || a.id - b.id;

const positionOf = (feature: Feature): Position => ({
  rank: TYPE_RANK[feature.osmType],
  id: feature.osmId,
});

const describeLine = (line: Buffer): string => {
  const text = line.toString("utf8");
  return JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text);
};

export const readingAtOnce = <T>(source: AsyncIterable<T>): AsyncIterable<T> => {
  const iterator = source[Symbol.asyncIterator]();
  const first = iterator.next();
  first.catch(() => undefined);
  let started = false;
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (started) return iterator.next();
        started = true;
        return first;
      },
      return: async (value?: unknown) =>
        (await iterator.return?.(value)) ?? { done: true, value: undefined },
    }),
  };
};

export const createOplMerge = ({
  features,
  locationsOnWays,
  beforeEnd,
}: OplMergeOptions): OplMerge => {
  const stats: OplMergeStats = { objects: 0, changed: 0, added: 0, plain: 0 };
  let newest: Buffer | undefined;
  let last: { position: Position; type: OsmType; id: number } | undefined;
  let next: Feature | undefined;

  const advance = async (): Promise<void> => {
    const result = await features.next();
    next = result.done === true ? undefined : result.value;
  };

  const missingError = (feature: Feature): Error =>
    new FileMismatchError(
      `${label(feature.osmType, feature.osmId)} is in features but not in the input file.`,
      { featuresChanged: true },
    );

  const readTimestamp = (line: Buffer): void => {
    const at = line.indexOf(" t");
    if (at === -1) return;
    const from = at + 2;
    if (from + TIMESTAMP_LENGTH > line.length || line[from] === SPACE) return;
    if (
      newest === undefined ||
      line.compare(newest, 0, TIMESTAMP_LENGTH, from, from + TIMESTAMP_LENGTH) > 0
    ) {
      newest = Buffer.from(line.subarray(from, from + TIMESTAMP_LENGTH));
    }
  };

  const mergeLine = (line: Buffer, feature: Feature): Buffer | undefined => {
    const fields = line.toString("utf8").split(" ");
    const tagIndex = fields.findIndex(field => field.startsWith("T"));
    if (tagIndex === -1) {
      throw new Error(`OPL line without tags: ${describeLine(line)}`);
    }
    const result = mergeNames(parseOplTags(fields[tagIndex].slice(1)), feature.tags);
    if (result.kind === "mismatch") {
      throw new FileMismatchError(
        `${label(feature.osmType, feature.osmId)} differs between the input file and features: ${result.reason}.`,
        { featuresChanged: true },
      );
    }
    if (result.kind === "unchanged") return undefined;
    stats.changed++;
    stats.added += result.added;
    stats.plain += result.plain;
    fields[tagIndex] = `T${formatOplTags(result.tags)}`;
    return Buffer.from(`${fields.join(" ")}\n`, "utf8");
  };

  const handleLine = async (
    buffer: Buffer,
    start: number,
    end: number,
  ): Promise<Buffer | undefined> => {
    const osmType = TYPE_BY_BYTE.get(buffer[start]);
    if (osmType === undefined) {
      throw new Error(`Unexpected OPL line: ${describeLine(buffer.subarray(start, end))}`);
    }
    let index = start + 1;
    let negative = false;
    if (buffer[index] === 0x2d) {
      negative = true;
      index++;
    }
    let id = 0;
    const digitsStart = index;
    while (index < end && buffer[index] >= 0x30 && buffer[index] <= 0x39) {
      id = id * 10 + (buffer[index] - 0x30);
      index++;
    }
    if (index === digitsStart || (index < end && buffer[index] !== SPACE)) {
      throw new Error(`Unexpected OPL line: ${describeLine(buffer.subarray(start, end))}`);
    }
    if (negative) id = -id;
    const position = { rank: TYPE_RANK[osmType], id };
    if (last !== undefined && comparePositions(position, last.position) <= 0) {
      throw new FileMismatchError(
        `The input file is not sorted by type and ID (${label(osmType, id)} comes after ${label(last.type, last.id)}), ` +
          "so osm2pgsql cannot have imported it.",
      );
    }
    last = { position, type: osmType, id };
    stats.objects++;
    stats.lastType = osmType;
    const line = buffer.subarray(start, end);
    readTimestamp(line);
    if (locationsOnWays && osmType === "W") {
      const nodes = line.lastIndexOf(" N");
      if (nodes !== -1 && line.includes("xy", nodes + 2)) {
        throw new Error(
          `Way W${id} has a node reference without embedded coordinates. Export needs a complete set of way coordinates for LocationsOnWays output.`,
        );
      }
    }
    if (next !== undefined && comparePositions(positionOf(next), position) < 0) {
      throw missingError(next);
    }
    if (next === undefined || comparePositions(positionOf(next), position) !== 0) return undefined;
    const merged = mergeLine(line, next);
    await advance();
    return merged;
  };

  async function* transform(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    const chunks = readingAtOnce(source);
    await advance();
    let rest: Buffer | undefined;
    for await (const chunk of chunks) {
      const buffer = rest === undefined ? chunk : Buffer.concat([rest, chunk]);
      const parts: Buffer[] = [];
      let copyFrom = 0;
      let start = 0;
      for (;;) {
        const newline = buffer.indexOf(NEWLINE, start);
        if (newline === -1) break;
        if (newline > start) {
          const merged = await handleLine(buffer, start, newline);
          if (merged !== undefined) {
            if (start > copyFrom) parts.push(buffer.subarray(copyFrom, start));
            parts.push(merged);
            copyFrom = newline + 1;
          }
        }
        start = newline + 1;
      }
      if (start > copyFrom) parts.push(buffer.subarray(copyFrom, start));
      rest = start < buffer.length ? Buffer.from(buffer.subarray(start)) : undefined;
      if (parts.length === 1) yield parts[0];
      else if (parts.length > 1) yield Buffer.concat(parts);
    }
    if (rest !== undefined && rest.length > 0) {
      const merged = await handleLine(rest, 0, rest.length);
      yield merged ?? Buffer.concat([rest, Buffer.from("\n")]);
    }
    await beforeEnd?.();
    if (next !== undefined) throw missingError(next);
    if (newest !== undefined) stats.newestTimestamp = newest.toString("latin1");
  }

  return { stats, transform };
};
