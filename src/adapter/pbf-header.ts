import { deflateSync, inflateSync } from "node:zlib";

export type BoundingBox = [minLon: number, minLat: number, maxLon: number, maxLat: number];

type Field = { number: number; wireType: number; value: number | Buffer };

const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_BYTES = 2;
const WIRE_32BIT = 5;

const BBOX_FIELD = 1;
const HEADER_TYPE = "OSMHeader";

export class PbfFormatError extends Error {
  constructor(message: string) {
    super(`The PBF data osmium wrote is not as expected: ${message}`);
    this.name = "PbfFormatError";
  }
}

const readVarint = (buffer: Buffer, start: number): [number, number] => {
  let value = 0;
  let factor = 1;
  let index = start;
  for (;;) {
    if (index >= buffer.length) throw new PbfFormatError("a number runs past the end of a block");
    const byte = buffer[index++];
    value += (byte & 0x7f) * factor;
    if (byte < 0x80) return [value, index];
    factor *= 128;
    if (factor > 2 ** 63) throw new PbfFormatError("a number is too long");
  }
};

export const encodeVarint = (value: number): Buffer => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Cannot encode ${value} as a varint`);
  }
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
};

const zigzag = (value: number): number => (value >= 0 ? value * 2 : -value * 2 - 1);

const key = (number: number, wireType: number): Buffer => encodeVarint(number * 8 + wireType);

const varintField = (number: number, value: number): Buffer =>
  Buffer.concat([key(number, WIRE_VARINT), encodeVarint(value)]);

const bytesField = (number: number, value: Buffer): Buffer =>
  Buffer.concat([key(number, WIRE_BYTES), encodeVarint(value.length), value]);

export const parseFields = (buffer: Buffer): Field[] => {
  const fields: Field[] = [];
  let index = 0;
  while (index < buffer.length) {
    const [fieldKey, afterKey] = readVarint(buffer, index);
    const number = Math.floor(fieldKey / 8);
    const wireType = fieldKey % 8;
    index = afterKey;
    if (wireType === WIRE_VARINT) {
      const [value, after] = readVarint(buffer, index);
      fields.push({ number, wireType, value });
      index = after;
    } else if (wireType === WIRE_BYTES) {
      const [length, after] = readVarint(buffer, index);
      if (after + length > buffer.length) {
        throw new PbfFormatError("a field runs past the end of a block");
      }
      fields.push({ number, wireType, value: buffer.subarray(after, after + length) });
      index = after + length;
    } else if (wireType === WIRE_64BIT || wireType === WIRE_32BIT) {
      const size = wireType === WIRE_64BIT ? 8 : 4;
      if (index + size > buffer.length) {
        throw new PbfFormatError("a field runs past the end of a block");
      }
      fields.push({ number, wireType, value: buffer.subarray(index, index + size) });
      index += size;
    } else {
      throw new PbfFormatError(`unknown wire type ${wireType}`);
    }
  }
  return fields;
};

const nanodegrees = (degrees: number): number => Math.round(degrees * 1e7) * 100;

export const encodeBoundingBox = ([minLon, minLat, maxLon, maxLat]: BoundingBox): Buffer =>
  Buffer.concat([
    varintField(1, zigzag(nanodegrees(minLon))),
    varintField(2, zigzag(nanodegrees(maxLon))),
    varintField(3, zigzag(nanodegrees(maxLat))),
    varintField(4, zigzag(nanodegrees(minLat))),
  ]);

const bytesOf = (fields: Field[], number: number): Buffer | undefined => {
  const value = fields.find(field => field.number === number)?.value;
  return Buffer.isBuffer(value) ? value : undefined;
};

const numberOf = (fields: Field[], number: number): number | undefined => {
  const value = fields.find(field => field.number === number)?.value;
  return typeof value === "number" ? value : undefined;
};

const readBlobData = (blob: Buffer): Buffer => {
  const fields = parseFields(blob);
  const raw = bytesOf(fields, 1);
  if (raw !== undefined) return raw;
  const zlib = bytesOf(fields, 3);
  if (zlib !== undefined) return inflateSync(zlib);
  throw new PbfFormatError("the header block is compressed in a way this tool cannot read");
};

const headerBlock = (data: Buffer): Buffer => {
  const blob = Buffer.concat([varintField(2, data.length), bytesField(3, deflateSync(data))]);
  const blobHeader = Buffer.concat([
    bytesField(1, Buffer.from(HEADER_TYPE)),
    varintField(3, blob.length),
  ]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(blobHeader.length);
  return Buffer.concat([size, blobHeader, blob]);
};

type Block = { blobHeader: Buffer; blob: Buffer; end: number };

const readBlock = (buffer: Buffer): Block | undefined => {
  if (buffer.length < 4) return undefined;
  const headerSize = buffer.readUInt32BE(0);
  if (buffer.length < 4 + headerSize) return undefined;
  const blobHeader = buffer.subarray(4, 4 + headerSize);
  const fields = parseFields(blobHeader);
  const dataSize = numberOf(fields, 3);
  if (dataSize === undefined) throw new PbfFormatError("the first block has no size");
  const type = bytesOf(fields, 1)?.toString("utf8");
  if (type !== HEADER_TYPE) {
    throw new PbfFormatError(`the first block is ${JSON.stringify(type)}, not ${HEADER_TYPE}`);
  }
  const end = 4 + headerSize + dataSize;
  if (buffer.length < end) return undefined;
  return { blobHeader, blob: buffer.subarray(4 + headerSize, end), end };
};

export const addBoundingBox = (firstBlock: Buffer, box: BoundingBox): Buffer => {
  const block = readBlock(firstBlock);
  if (block === undefined) throw new PbfFormatError("the header block is cut short");
  const data = readBlobData(block.blob);
  if (parseFields(data).some(field => field.number === BBOX_FIELD)) {
    return firstBlock.subarray(0, block.end);
  }
  return headerBlock(Buffer.concat([data, bytesField(BBOX_FIELD, encodeBoundingBox(box))]));
};

const MAX_HEADER_BYTES = 64 * 1024 * 1024;

export const createBoundingBoxPatch = (box: BoundingBox | undefined) =>
  async function* (source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    let pending: Buffer | undefined = box === undefined ? undefined : Buffer.alloc(0);
    for await (const chunk of source) {
      if (pending === undefined || box === undefined) {
        yield chunk;
        continue;
      }
      pending = Buffer.concat([pending, chunk]);
      const block = readBlock(pending);
      if (block === undefined) {
        if (pending.length > MAX_HEADER_BYTES)
          throw new PbfFormatError("the header block is too large");
        continue;
      }
      yield addBoundingBox(pending.subarray(0, block.end), box);
      if (block.end < pending.length) yield pending.subarray(block.end);
      pending = undefined;
    }
    if (pending !== undefined && pending.length > 0) {
      throw new PbfFormatError("the output ends inside its header block");
    }
  };
