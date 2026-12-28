import { Unzlib, zlibSync } from "fflate";

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_MAX_REQUEST_BYTES = AVATAR_MAX_BYTES + 64 * 1024;
const MAX_DIMENSION = 1024;
const MAX_PIXELS = 1024 * 1024;
const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const encoder = new TextEncoder();

class AvatarValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AvatarValidationError";
  }
}
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let value = n;
  for (let bit = 0; bit < 8; bit += 1)
    value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  crcTable[n] = value >>> 0;
}
const crc32 = (bytes: Uint8Array) => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return ~crc >>> 0;
};
const join = (parts: Uint8Array[]) => {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
};
const writeChunk = (type: string, data: Uint8Array) => {
  const body = join([encoder.encode(type), data]);
  const length = new Uint8Array(4);
  const checksum = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, data.length);
  new DataView(checksum.buffer).setUint32(0, crc32(body));
  return join([length, body, checksum]);
};
const fail = (message: string): never => {
  throw new AvatarValidationError(message);
};
const paeth = (left: number, up: number, upperLeft: number) => {
  const estimate = left + up - upperLeft;
  const distances = [
    Math.abs(estimate - left),
    Math.abs(estimate - up),
    Math.abs(estimate - upperLeft),
  ];
  return distances[0]! <= distances[1]! && distances[0]! <= distances[2]!
    ? left
    : distances[1]! <= distances[2]!
      ? up
      : upperLeft;
};
const inflateBounded = (compressed: Uint8Array, expectedLength: number) => {
  const parts: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  const inflater = new Unzlib((part) => {
    total += part.length;
    if (total > expectedLength) {
      overflow = true;
      return;
    }
    parts.push(part);
  });
  try {
    inflater.push(compressed, true);
  } catch {
    fail("PNG image data could not be decompressed");
  }
  if (overflow || total !== expectedLength) fail("PNG decoded size does not match dimensions");
  return join(parts);
};
const validChunkType = (type: Uint8Array) =>
  type.length === 4 &&
  type.every((byte) => (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122));
const decodePixels = (raw: Uint8Array, width: number, height: number, channels: number) => {
  const stride = width * channels;
  const pixels = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y += 1) {
    const source = y * (stride + 1);
    const target = y * stride;
    const filter = raw[source];
    if (filter === undefined || filter > 4) fail("PNG uses an unsupported filter");
    for (let x = 0; x < stride; x += 1) {
      const encoded = raw[source + x + 1];
      if (encoded === undefined) fail("PNG scanline is truncated");
      const left = x >= channels ? pixels[target + x - channels]! : 0;
      const up = y > 0 ? pixels[target - stride + x]! : 0;
      const upperLeft = y > 0 && x >= channels ? pixels[target - stride + x - channels]! : 0;
      const predictor =
        filter === 1
          ? left
          : filter === 2
            ? up
            : filter === 3
              ? Math.floor((left + up) / 2)
              : filter === 4
                ? paeth(left, up, upperLeft)
                : 0;
      pixels[target + x] = (encoded! + predictor) & 0xff;
    }
  }
  return pixels;
};
const encodePng = (pixels: Uint8Array, width: number, height: number, channels: number) => {
  const stride = width * channels;
  const scanlines = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y += 1)
    scanlines.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  const output = join([
    PNG_SIGNATURE,
    writeChunk("IHDR", ihdr),
    writeChunk("IDAT", zlibSync(scanlines)),
    writeChunk("IEND", new Uint8Array()),
  ]);
  if (output.length > AVATAR_MAX_BYTES) fail("cleaned avatar is too large");
  return output;
};

export type SanitizedAvatar = {
  bytes: Uint8Array;
  width: number;
  height: number;
  mimeType: "image/png";
};

export async function sanitizeAvatar(input: File | Uint8Array): Promise<SanitizedAvatar> {
  if (input instanceof File && input.size > AVATAR_MAX_BYTES) fail("avatar file is too large");
  const bytes = input instanceof File ? new Uint8Array(await input.arrayBuffer()) : input;
  if (bytes.length === 0 || bytes.length > AVATAR_MAX_BYTES) fail("avatar file is too large");
  if (
    bytes.length < PNG_SIGNATURE.length ||
    PNG_SIGNATURE.some((value, index) => bytes[index] !== value)
  )
    fail("avatar must be a PNG");

  let offset = PNG_SIGNATURE.length;
  let sawHeader = false;
  let sawEnd = false;
  let width = 0;
  let height = 0;
  let channels = 0;
  let compressedLength = 0;
  let idatEnded = false;
  const idat: Uint8Array[] = [];

  while (offset < bytes.length) {
    if (bytes.length - offset < 12) fail("PNG chunk is truncated");
    const chunkView = new DataView(bytes.buffer, bytes.byteOffset + offset, bytes.length - offset);
    const length = chunkView.getUint32(0);
    if (length > AVATAR_MAX_BYTES || offset + 12 + length > bytes.length)
      fail("PNG chunk length is invalid");
    const typeBytes = bytes.subarray(offset + 4, offset + 8);
    if (!validChunkType(typeBytes)) fail("PNG chunk type is invalid");
    const type = String.fromCharCode(...typeBytes);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const expectedCrc = new DataView(
      bytes.buffer,
      bytes.byteOffset + offset + 8 + length,
      4,
    ).getUint32(0);
    if (expectedCrc !== crc32(bytes.subarray(offset + 4, offset + 8 + length)))
      fail("PNG CRC check failed");
    if (!sawHeader && type !== "IHDR") fail("PNG must start with IHDR");
    if (sawEnd) fail("PNG has data after IEND");

    if (type === "IHDR") {
      if (sawHeader || length !== 13) fail("PNG IHDR is invalid");
      sawHeader = true;
      const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = header.getUint32(0);
      height = header.getUint32(4);
      const bitDepth = data[8];
      const colorType = data[9];
      if (
        !width ||
        !height ||
        width > MAX_DIMENSION ||
        height > MAX_DIMENSION ||
        width * height > MAX_PIXELS
      )
        fail("avatar dimensions exceed the limit");
      if (
        bitDepth !== 8 ||
        (colorType !== 2 && colorType !== 6) ||
        data[10] !== 0 ||
        data[11] !== 0 ||
        data[12] !== 0
      )
        fail("only non-interlaced 8-bit RGB/RGBA PNGs are supported");
      channels = colorType === 6 ? 4 : 3;
    } else if (type === "IDAT") {
      if (!sawHeader || sawEnd || idatEnded) fail("PNG IDAT chunks must be contiguous");
      compressedLength += data.length;
      if (compressedLength > AVATAR_MAX_BYTES) fail("PNG compressed data is too large");
      idat.push(data);
    } else if (type === "IEND") {
      if (length !== 0 || !sawHeader || idat.length === 0) fail("PNG is missing image data");
      sawEnd = true;
    } else {
      if (idat.length > 0) idatEnded = true;
      const critical = ((typeBytes[0] ?? 0) & 0x20) === 0;
      if (critical && type !== "PLTE") fail("PNG contains an unsupported critical chunk");
      if (type === "PLTE" && idat.length > 0) fail("PNG PLTE must precede IDAT");
    }

    offset += 12 + length;
    if (sawEnd && offset !== bytes.length) fail("PNG has data after IEND");
  }

  if (!sawHeader || !sawEnd || channels === 0) fail("PNG structure is incomplete");
  const stride = width * channels;
  const raw = inflateBounded(join(idat), height * (stride + 1));
  const pixels = decodePixels(raw, width, height, channels);
  return {
    bytes: encodePng(pixels, width, height, channels),
    width,
    height,
    mimeType: "image/png",
  };
}

const ownerSegment = (ownerId: string) => /^[A-Za-z0-9_-]{1,64}$/.test(ownerId);
const avatarName = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.png$/i;
export function isAvatarOwnedBy(key: string, ownerId: string): boolean {
  return (
    ownerSegment(ownerId) &&
    key.startsWith("avatars/" + ownerId + "/") &&
    avatarName.test(key.slice(ownerId.length + 9))
  );
}
export async function cleanupAvatarUpload(
  bucket: Pick<R2Bucket, "delete">,
  key: string,
  ownerId: string,
): Promise<boolean> {
  if (!isAvatarOwnedBy(key, ownerId)) return false;
  await bucket.delete(key);
  return true;
}
