import { deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  addBoundingBox,
  type BoundingBox,
  createBoundingBoxPatch,
  encodeBoundingBox,
  encodeVarint,
  parseFields,
  PbfFormatError,
} from "./pbf-header";

const varint = (value: number): Buffer => encodeVarint(value);

const field = (number: number, value: Buffer): Buffer =>
  Buffer.concat([varint(number * 8 + 2), varint(value.length), value]);

const numberField = (number: number, value: number): Buffer =>
  Buffer.concat([varint(number * 8), varint(value)]);

const block = (type: string, data: Buffer, compress = true): Buffer => {
  const blob = compress
    ? Buffer.concat([numberField(2, data.length), field(3, deflateSync(data))])
    : field(1, data);
  const blobHeader = Buffer.concat([field(1, Buffer.from(type)), numberField(3, blob.length)]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(blobHeader.length);
  return Buffer.concat([size, blobHeader, blob]);
};

const HEADER_DATA = Buffer.concat([
  field(4, Buffer.from("OsmSchema-V0.6")),
  field(4, Buffer.from("DenseNodes")),
  field(16, Buffer.from("osmium/1.19.1")),
]);

const BOX: BoundingBox = [-79.840396, 44.958969, -57.089082, 62.626196];

const headerDataOf = (fileBlock: Buffer): Buffer => {
  const headerSize = fileBlock.readUInt32BE(0);
  const blobHeader = parseFields(fileBlock.subarray(4, 4 + headerSize));
  const dataSize = blobHeader.find(item => item.number === 3)?.value as number;
  const blob = parseFields(fileBlock.subarray(4 + headerSize, 4 + headerSize + dataSize));
  expect(fileBlock.length).toBe(4 + headerSize + dataSize);
  const zlib = blob.find(item => item.number === 3)?.value as Buffer;
  const rawSize = blob.find(item => item.number === 2)?.value as number;
  const data = inflateSync(zlib);
  expect(data.length).toBe(rawSize);
  return data;
};

const unzigzag = (value: number): number => (value % 2 === 0 ? value / 2 : -(value + 1) / 2);

describe("encodeVarint", () => {
  it("encodes as protobuf does", () => {
    expect([...encodeVarint(0)]).toEqual([0]);
    expect([...encodeVarint(127)]).toEqual([127]);
    expect([...encodeVarint(300)]).toEqual([0xac, 0x02]);
    expect(encodeVarint(2 ** 40).length).toBe(6);
    expect(() => encodeVarint(-1)).toThrow(RangeError);
    expect(() => encodeVarint(1.5)).toThrow(RangeError);
  });
});

describe("parseFields", () => {
  it("reads fixed-size fields, and refuses any field that runs past the end", () => {
    const fixed = Buffer.from([0x09, 1, 2, 3, 4, 5, 6, 7, 8, 0x15, 9, 10, 11, 12]);
    expect(parseFields(fixed).map(item => [item.number, item.wireType, item.value])).toEqual([
      [1, 1, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])],
      [2, 5, Buffer.from([9, 10, 11, 12])],
    ]);
    for (const cut of [
      Buffer.from([0x09, 1, 2, 3]),
      Buffer.from([0x15, 1]),
      Buffer.from([0x0a, 5, 1]),
    ]) {
      expect(() => parseFields(cut)).toThrow(PbfFormatError);
    }
  });
});

describe("encodeBoundingBox", () => {
  it("writes left, right, top and bottom in nanodegrees, zigzag-encoded", () => {
    const fields = parseFields(encodeBoundingBox(BOX));
    expect(fields.map(item => [item.number, unzigzag(item.value as number)])).toEqual([
      [1, -79_840_396_000],
      [2, -57_089_082_000],
      [3, 62_626_196_000],
      [4, 44_958_969_000],
    ]);
  });
});

describe("addBoundingBox", () => {
  it("adds the box to a header block that has none, keeping the rest", () => {
    const patched = addBoundingBox(block("OSMHeader", HEADER_DATA), BOX);
    const data = headerDataOf(patched);
    expect(data.subarray(0, HEADER_DATA.length).equals(HEADER_DATA)).toBe(true);
    const fields = parseFields(data);
    const box = fields.find(item => item.number === 1)?.value as Buffer;
    expect(box.equals(encodeBoundingBox(BOX))).toBe(true);
  });

  it("reads an uncompressed header block too", () => {
    const patched = addBoundingBox(block("OSMHeader", HEADER_DATA, false), BOX);
    expect(parseFields(headerDataOf(patched)).some(item => item.number === 1)).toBe(true);
  });

  it("leaves a header block that already has a box as it is", () => {
    const withBox = block(
      "OSMHeader",
      Buffer.concat([field(1, encodeBoundingBox(BOX)), HEADER_DATA]),
    );
    expect(addBoundingBox(withBox, [0, 0, 1, 1]).equals(withBox)).toBe(true);
  });

  it("refuses a first block that is not the header", () => {
    expect(() => addBoundingBox(block("OSMData", HEADER_DATA), BOX)).toThrow(PbfFormatError);
  });
});

const run = async (box: BoundingBox | undefined, chunks: Buffer[]): Promise<Buffer> => {
  const parts: Buffer[] = [];
  const source = (async function* () {
    yield* chunks;
  })();
  for await (const part of createBoundingBoxPatch(box)(source)) parts.push(part);
  return Buffer.concat(parts);
};

const split = (buffer: Buffer, size: number): Buffer[] => {
  const chunks: Buffer[] = [];
  for (let start = 0; start < buffer.length; start += size) {
    chunks.push(buffer.subarray(start, start + size));
  }
  return chunks;
};

describe("createBoundingBoxPatch", () => {
  const header = block("OSMHeader", HEADER_DATA);
  const data = block("OSMData", Buffer.from("rest of the file"));
  const file = Buffer.concat([header, data]);

  it("patches the first block and passes the rest through, however it is cut", async () => {
    const expected = Buffer.concat([addBoundingBox(header, BOX), data]);
    for (const size of [1, 3, 10, file.length]) {
      expect((await run(BOX, split(file, size))).equals(expected)).toBe(true);
    }
  });

  it("passes everything through without a box", async () => {
    expect((await run(undefined, split(file, 7))).equals(file)).toBe(true);
  });

  it("fails on output that ends inside the header block", async () => {
    await expect(run(BOX, [file.subarray(0, 10)])).rejects.toThrow(PbfFormatError);
  });

  it("passes empty output through", async () => {
    expect((await run(BOX, [])).length).toBe(0);
  });
});
