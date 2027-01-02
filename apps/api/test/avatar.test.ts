import { zlibSync, unzlibSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  AVATAR_MAX_BYTES,
  cleanupAvatarUpload,
  isAvatarOwnedBy,
  sanitizeAvatar,
} from "../src/services/avatar";

const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
const crc32 = (input: Uint8Array) => {
  let crc = 0xffffffff;
  for (const byte of input) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return ~crc >>> 0;
};
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const u32 = (value: number) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
};
const chunk = (type: string, data: Uint8Array, corrupt = false) => {
  const typeBytes = new TextEncoder().encode(type);
  const body = concat(typeBytes, data);
  const checksum = u32(crc32(body));
  if (corrupt) checksum[3] = checksum[3]! ^ 1;
  return concat(u32(data.length), body, checksum);
};
type PngOptions = {
  width?: number;
  height?: number;
  colorType?: number;
  bitDepth?: number;
  interlace?: number;
  scanlines?: Uint8Array;
  extra?: Uint8Array;
  corruptIdat?: boolean;
};
const makePng = (options: PngOptions = {}) => {
  const width = options.width ?? 2;
  const height = options.height ?? 1;
  const colorType = options.colorType ?? 2;
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const scanlines = options.scanlines ?? new Uint8Array(height * (stride + 1));
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = options.bitDepth ?? 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = options.interlace ?? 0;
  return concat(
    signature,
    chunk("IHDR", ihdr),
    options.extra ?? new Uint8Array(),
    chunk("IDAT", zlibSync(scanlines), options.corruptIdat),
    chunk("IEND", new Uint8Array()),
  );
};
const asFile = (bytes: Uint8Array) =>
  new File([bytes.buffer as ArrayBuffer], "avatar.png", { type: "image/png" });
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
const filteredScanlines = (
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: number,
  filter: number,
) => {
  const stride = width * channels;
  const scanlines = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const source = y * stride;
    const target = y * (stride + 1);
    scanlines[target] = filter;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? pixels[source + x - channels]! : 0;
      const up = y > 0 ? pixels[source - stride + x]! : 0;
      const upperLeft = y > 0 && x >= channels ? pixels[source - stride + x - channels]! : 0;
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
      scanlines[target + 1 + x] = (pixels[source + x]! - predictor + 256) & 0xff;
    }
  }
  return scanlines;
};
const outputPixels = (bytes: Uint8Array) => {
  let offset = 8;
  const idat: Uint8Array[] = [];
  let width = 0;
  let height = 0;
  let channels = 0;
  const types: string[] = [];
  while (offset < bytes.length) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
    const type = new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8));
    types.push(type);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = view.getUint32(0);
      height = view.getUint32(4);
      channels = data[9] === 6 ? 4 : 3;
    }
    if (type === "IDAT") idat.push(data);
    offset += 12 + length;
  }
  const raw = unzlibSync(concat(...idat));
  const stride = width * channels;
  const pixels = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y += 1) {
    pixels.set(raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride), y * stride);
  }
  return { pixels, types };
};

describe("avatar PNG service", () => {
  it("accepts all PNG filters and preserves RGB/RGBA pixels", async () => {
    const pixels = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
    for (const filter of [0, 1, 2, 3, 4]) {
      const result = await sanitizeAvatar(
        asFile(
          makePng({ width: 2, height: 2, scanlines: filteredScanlines(pixels, 2, 2, 3, filter) }),
        ),
      );
      expect(outputPixels(result.bytes).pixels).toEqual(pixels);
    }
    const rgba = await sanitizeAvatar(
      asFile(
        makePng({
          width: 1,
          height: 1,
          colorType: 6,
          scanlines: new Uint8Array([0, 1, 2, 3, 255]),
        }),
      ),
    );
    expect(rgba.width).toBe(1);
    expect(rgba.height).toBe(1);
    expect(outputPixels(rgba.bytes).pixels).toEqual(new Uint8Array([1, 2, 3, 255]));
  });

  it("strips metadata and emits canonical PNG chunks", async () => {
    const result = await sanitizeAvatar(
      asFile(makePng({ extra: chunk("tEXt", new TextEncoder().encode("secret")) })),
    );
    expect(result.mimeType).toBe("image/png");
    expect(outputPixels(result.bytes).types).toEqual(["IHDR", "IDAT", "IEND"]);
  });

  it("rejects unsupported PNG variants and bad CRCs", async () => {
    await expect(sanitizeAvatar(asFile(makePng({ bitDepth: 16 })))).rejects.toThrow();
    await expect(sanitizeAvatar(asFile(makePng({ colorType: 0 })))).rejects.toThrow();
    await expect(sanitizeAvatar(asFile(makePng({ interlace: 1 })))).rejects.toThrow();
    await expect(sanitizeAvatar(asFile(makePng({ corruptIdat: true })))).rejects.toThrow();
    await expect(sanitizeAvatar(asFile(new Uint8Array([1, 2, 3])))).rejects.toThrow();
  });

  it("rejects dimensions, malformed scanline lengths, and oversized input before decoding", async () => {
    await expect(sanitizeAvatar(asFile(makePng({ width: 1025 })))).rejects.toThrow();
    await expect(
      sanitizeAvatar(asFile(makePng({ scanlines: new Uint8Array([0, 1, 2]) }))),
    ).rejects.toThrow();
    await expect(sanitizeAvatar(asFile(new Uint8Array(AVATAR_MAX_BYTES + 1)))).rejects.toThrow();
  });

  it("recognizes owner-scoped keys and refuses foreign cleanup", async () => {
    const ownKey = "avatars/owner/123e4567-e89b-42d3-a456-426614174000.png";
    const otherKey = "avatars/other/123e4567-e89b-42d3-a456-426614174000.png";
    expect(isAvatarOwnedBy(ownKey, "owner")).toBe(true);
    expect(isAvatarOwnedBy(otherKey, "owner")).toBe(false);
    const deleted: string[] = [];
    const bucket = { delete: async (key: string) => void deleted.push(key) };
    expect(await cleanupAvatarUpload(bucket, ownKey, "owner")).toBe(true);
    expect(await cleanupAvatarUpload(bucket, otherKey, "owner")).toBe(false);
    expect(deleted).toEqual([ownKey]);
  });
});
