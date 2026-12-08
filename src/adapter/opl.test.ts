import { describe, expect, it } from "vitest";
import type { Feature } from "../core/gap-analyzer";
import {
  ADVICE,
  CHANGED_FEATURES_ADVICE,
  createOplMerge,
  decodeOplText,
  encodeOplText,
  FileMismatchError,
  formatOplTags,
  parseOplTags,
  readingAtOnce,
} from "./opl";

const OSMIUM_ESCAPES: [string, string][] = [
  ["a b,c=d@e%f\ng\th", "a%20%b%2c%c%3d%d%40%e%25%f%0a%g%09%h"],
  ["القاهرة", "%0627%%0644%%0642%%0627%%0647%%0631%%0629%"],
  ["北京 🙂", "%5317%%4eac%%20%%1f642%"],
  ["Москва ­soft¡ÿ", "Москва%20%%ad%soft¡ÿ"],
  ["k=ey", "k%3d%ey"],
  ["", ""],
];

describe("OPL text", () => {
  it("escapes exactly as osmium writes it", () => {
    for (const [text, escaped] of OSMIUM_ESCAPES) expect(encodeOplText(text)).toBe(escaped);
  });

  it("decodes what osmium writes", () => {
    for (const [text, escaped] of OSMIUM_ESCAPES) expect(decodeOplText(escaped)).toBe(text);
  });

  it("decodes characters osmium leaves unescaped, and upper-case hex", () => {
    expect(decodeOplText("Jérôme")).toBe("Jérôme");
    expect(decodeOplText("%4EAC%")).toBe("京");
  });

  it("rejects a broken escape", () => {
    expect(() => decodeOplText("a%20")).toThrow(/Malformed OPL escape/);
    expect(() => decodeOplText("a%zz%")).toThrow(/Malformed OPL escape/);
    expect(() => decodeOplText("a%%")).toThrow(/Malformed OPL escape/);
    expect(() => decodeOplText("a%110000%")).toThrow(/Malformed OPL escape/);
  });

  it("parses and formats a tag field", () => {
    const field = "name=a%20%b,name:zh=%5317%%4eac%,k%3d%ey=";
    expect(parseOplTags(field)).toEqual([
      ["name", "a b"],
      ["name:zh", "北京"],
      ["k=ey", ""],
    ]);
    expect(formatOplTags(parseOplTags(field))).toBe(field);
    expect(parseOplTags("")).toEqual([]);
    expect(formatOplTags([])).toBe("");
    expect(() => parseOplTags("name")).toThrow(/Malformed OPL tag/);
  });
});

const LINES = [
  "n1 v1 dV c0 t2026-12-01T10:00:00Z i0 u Tplace=town,name=Laval x-73.6 y45.5",
  "n2 v1 dV c0 t2026-12-04T21:19:52Z i0 u T x-73.61 y45.51",
  "n3 v1 dV c0 t i0 u Tamenity=cafe,name=Caf%e9% x-73.6 y45.52",
  "w10 v3 dV c0 t2025-05-05T05:05:05Z i0 u Thighway=residential,name=У,name:sr=У Nn2,n1",
  "r20 v1 dV c0 t2024-01-01T00:00:00Z i0 u Ttype=multipolygon,name=Lac Mw10@outer",
];

const INPUT = `${LINES.join("\n")}\n`;

const features = (list: Feature[]): AsyncIterator<Feature> =>
  (async function* () {
    yield* list;
  })();

const collect = async (
  merge: ReturnType<typeof createOplMerge>,
  chunks: string[],
): Promise<string> => {
  const parts: Buffer[] = [];
  const source = (async function* () {
    for (const chunk of chunks) yield Buffer.from(chunk, "utf8");
  })();
  for await (const part of merge.transform(source)) parts.push(part);
  return Buffer.concat(parts).toString("utf8");
};

const collectBytes = async (
  merge: ReturnType<typeof createOplMerge>,
  text: string,
  size: number,
): Promise<string> => {
  const bytes = Buffer.from(text, "utf8");
  const source = (async function* () {
    for (let start = 0; start < bytes.length; start += size) {
      yield Buffer.from(bytes.subarray(start, start + size));
    }
  })();
  const parts: Buffer[] = [];
  for await (const part of merge.transform(source)) parts.push(part);
  return Buffer.concat(parts).toString("utf8");
};

const NAMED: Feature[] = [
  {
    osmType: "N",
    osmId: 1,
    tags: { place: "town", name: "Laval", "name:ru:x-translit": "Лаваль" },
  },
  { osmType: "N", osmId: 3, tags: { amenity: "cafe", name: "Café" } },
  {
    osmType: "W",
    osmId: 10,
    tags: { highway: "residential", name: "У", "name:sr": "У", "name:sr-Latn:x-translit": "U" },
  },
];

const EXPECTED = [
  "n1 v1 dV c0 t2026-12-01T10:00:00Z i0 u Tplace=town,name=Laval,name:ru=Лаваль,name:ru:x-translit=Лаваль x-73.6 y45.5",
  LINES[1],
  LINES[2],
  "w10 v3 dV c0 t2025-05-05T05:05:05Z i0 u Thighway=residential,name=У,name:sr=У,name:sr-Latn=U,name:sr-Latn:x-translit=U Nn2,n1",
  LINES[4],
].join("\n");

describe("readingAtOnce", () => {
  it("asks the source for its first item at once, and then hands out every item", async () => {
    const asked: string[] = [];
    const source: AsyncIterable<number> = {
      [Symbol.asyncIterator]: () => {
        let count = 0;
        return {
          next: () => {
            asked.push(`next ${count}`);
            count++;
            return Promise.resolve(
              count <= 2 ? { done: false, value: count } : { done: true, value: undefined },
            );
          },
        };
      },
    };
    const reading = readingAtOnce(source);
    expect(asked).toEqual(["next 0"]);
    const items: number[] = [];
    for await (const item of reading) items.push(item);
    expect(items).toEqual([1, 2]);
    expect(asked).toEqual(["next 0", "next 1", "next 2"]);
  });

  it("passes an early stop on to the source", async () => {
    let returned = false;
    const source = (async function* () {
      try {
        yield 1;
        yield 2;
      } finally {
        returned = true;
      }
    })();
    for await (const item of readingAtOnce(source)) {
      expect(item).toBe(1);
      break;
    }
    expect(returned).toBe(true);
  });

  it("keeps a failure of the first item until it is asked for", async () => {
    const source = (async function* () {
      yield* [];
      throw new Error("broken");
    })();
    const reading = readingAtOnce(source);
    await new Promise(resolve => setTimeout(resolve, 10));
    await expect(reading[Symbol.asyncIterator]().next()).rejects.toThrow("broken");
  });
});

describe("createOplMerge", () => {
  it("rewrites only the lines whose names changed, and counts", async () => {
    const merge = createOplMerge({ features: features(NAMED) });
    expect(await collect(merge, [INPUT])).toBe(`${EXPECTED}\n`);
    expect(merge.stats).toEqual({
      objects: 5,
      changed: 2,
      added: 2,
      plain: 2,
      newestTimestamp: "2026-12-04T21:19:52Z",
      lastType: "R",
    });
  });

  it("gives the same output however the input is cut into chunks", async () => {
    for (const size of [1, 2, 3, 7, 64]) {
      const merge = createOplMerge({ features: features(NAMED) });
      expect(await collectBytes(merge, INPUT, size)).toBe(`${EXPECTED}\n`);
      expect(merge.stats.changed).toBe(2);
    }
  });

  it("copies a last line that has no newline, and ends it with one", async () => {
    const merge = createOplMerge({ features: features([]) });
    expect(await collect(merge, [LINES[0]])).toBe(`${LINES[0]}\n`);
    const changed = createOplMerge({ features: features([NAMED[0]]) });
    expect(await collect(changed, [LINES[0]])).toBe(`${EXPECTED.split("\n")[0]}\n`);
  });

  it("copies input without any feature unchanged", async () => {
    const merge = createOplMerge({ features: features([]) });
    expect(await collect(merge, [INPUT])).toBe(INPUT);
    expect(merge.stats).toMatchObject({ objects: 5, changed: 0 });
  });

  it("leaves the newest timestamp out when no object has one", async () => {
    const merge = createOplMerge({ features: features([]) });
    await collect(merge, ["n2 v1 dV c0 t i0 u T x1 y2\n", "n3 T x1 y2\n"]);
    expect(merge.stats.newestTimestamp).toBeUndefined();
  });

  it("fails when the input is not sorted by type and ID", async () => {
    for (const input of [
      `${LINES[1]}\n${LINES[0]}\n`,
      `${LINES[0]}\n${LINES[0]}\n`,
      `${LINES[3]}\n${LINES[0]}\n`,
      `${LINES[4]}\n${LINES[3]}\n`,
    ]) {
      const merge = createOplMerge({ features: features([]) });
      const error = await collect(merge, [input]).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(FileMismatchError);
      expect((error as Error).message).toMatch(
        /^The input file is not sorted by type and ID \(.+ comes after .+\), so osm2pgsql cannot have imported it\.\n/,
      );
      expect((error as Error).message.endsWith(`\n${ADVICE}`)).toBe(true);
    }
  });

  it("fails when a feature is not in the input file", async () => {
    const missing = createOplMerge({
      features: features([{ osmType: "N", osmId: 2, tags: { name: "x" } }, NAMED[1]]),
    });
    await expect(collect(missing, [`${LINES[0]}\n${LINES[2]}\n`])).rejects.toThrow(
      `N2 is in features but not in the input file.\n${ADVICE} ${CHANGED_FEATURES_ADVICE}`,
    );
    await expect(collect(missing, [`${LINES[0]}\n${LINES[2]}\n`])).rejects.toBeInstanceOf(
      FileMismatchError,
    );
    const after = createOplMerge({
      features: features([{ osmType: "R", osmId: 99, tags: { name: "x" } }]),
    });
    await expect(collect(after, [INPUT])).rejects.toThrow(
      /R99 is in features but not in the input file\./,
    );
  });

  it("fails when a feature's tags differ from the file's, naming the feature", async () => {
    const merge = createOplMerge({
      features: features([{ osmType: "N", osmId: 1, tags: { place: "city", name: "Laval" } }]),
    });
    const error = await collect(merge, [INPUT]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FileMismatchError);
    expect((error as Error).message).toBe(
      `N1 differs between the input file and features: place is "town" in the file but "city" in features.\n${ADVICE} ${CHANGED_FEATURES_ADVICE}`,
    );
  });

  it("writes a marker's value under the plain key, escaped as osmium does", async () => {
    const merge = createOplMerge({
      features: features([
        {
          osmType: "R",
          osmId: 20,
          tags: { type: "multipolygon", name: "Lac", "name:ja:x-translit": "ラク" },
        },
      ]),
    });
    const output = await collect(merge, [INPUT]);
    expect(output.split("\n")[4]).toBe(
      "r20 v1 dV c0 t2024-01-01T00:00:00Z i0 u Ttype=multipolygon,name=Lac,name:ja=%30e9%%30af%,name:ja:x-translit=%30e9%%30af% Mw10@outer",
    );
    expect(merge.stats).toMatchObject({ changed: 1, added: 1, plain: 1 });
  });

  it("waits for beforeEnd, and fails with its error, before the final checks", async () => {
    const merge = createOplMerge({
      features: features([{ osmType: "R", osmId: 99, tags: {} }]),
      beforeEnd: () => Promise.reject(new Error("osmium failed")),
    });
    await expect(collect(merge, [INPUT])).rejects.toThrow("osmium failed");
  });

  it("rejects a line that is not a node, way or relation", async () => {
    for (const line of ["c1 k2\n", "nX v1\n", "n12x v1\n"]) {
      const merge = createOplMerge({ features: features([]) });
      await expect(collect(merge, [line])).rejects.toThrow(/Unexpected OPL line/);
    }
  });

  it("rejects a feature's line that has no tag field", async () => {
    const merge = createOplMerge({
      features: features([{ osmType: "N", osmId: 5, tags: {} }]),
    });
    await expect(collect(merge, ["n5 v1 x1 y2\n"])).rejects.toThrow(/OPL line without tags/);
  });
});
