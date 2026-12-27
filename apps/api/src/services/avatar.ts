import type { AvatarRef, AvatarUploadResponse } from "@shiguang/shared";
import { AVATAR_PRESET_IDS, newId } from "@shiguang/shared";
import { avatarUrlForUpload } from "../durable/repos/settings";
import type { SqliteExecutor } from "../durable/sqlite";
import { badRequest } from "../lib/errors";
import type { MediaStore } from "./media";

export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
export const MIN_AVATAR_DIMENSION = 32;
export const MAX_AVATAR_DIMENSION = 4096;
export const AVATAR_KEY_PREFIX = "avatars/owner/";
export const AVATAR_KEY_PATTERN =
  /^avatars\/owner\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpg|webp)$/;

export type AvatarImageFormat = {
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  ext: "png" | "jpg" | "webp";
  width: number;
  height: number;
  bytes: Uint8Array;
};

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_STRIPPED_CHUNKS = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);
const WEBP_STRIPPED_CHUNKS = new Set(["EXIF", "XMP "]);

const ALLOWED_DECLARED_MIMES = new Map<string, "image/png" | "image/jpeg" | "image/webp">([
  ["image/png", "image/png"],
  ["image/jpeg", "image/jpeg"],
  ["image/jpg", "image/jpeg"],
  ["image/webp", "image/webp"],
]);

const readU16BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;

const readU32BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset]! << 24) |
    (bytes[offset + 1]! << 16) |
    (bytes[offset + 2]! << 8) |
    bytes[offset + 3]!) >>>
  0;

const readU16LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;

const readU24LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) >>> 0;

const readU32LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)) >>>
  0;

const writeU32LE = (target: Uint8Array, offset: number, value: number): void => {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
};

const readAscii4 = (bytes: Uint8Array, offset: number): string =>
  String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);

const concatChunks = (chunks: readonly Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
};

const assertDimensions = (width: number, height: number): void => {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < MIN_AVATAR_DIMENSION ||
    height < MIN_AVATAR_DIMENSION ||
    width > MAX_AVATAR_DIMENSION ||
    height > MAX_AVATAR_DIMENSION
  ) {
    throw badRequest(`头像尺寸需在 ${MIN_AVATAR_DIMENSION}–${MAX_AVATAR_DIMENSION} 像素之间`);
  }
};

const isPng = (bytes: Uint8Array): boolean =>
  bytes.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, idx) => bytes[idx] === byte);

const isJpeg = (bytes: Uint8Array): boolean =>
  bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

const isWebp = (bytes: Uint8Array): boolean =>
  bytes.length >= 12 && readAscii4(bytes, 0) === "RIFF" && readAscii4(bytes, 8) === "WEBP";

const sanitizePng = (bytes: Uint8Array): AvatarImageFormat => {
  const kept: Uint8Array[] = [PNG_SIGNATURE];
  let offset = PNG_SIGNATURE.length;
  let width: number | null = null;
  let height: number | null = null;
  let sawIend = false;

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) {
      throw badRequest("PNG 文件结构损坏");
    }
    const length = readU32BE(bytes, offset);
    if (length > bytes.length - (offset + 12)) {
      throw badRequest("PNG 数据块长度异常");
    }
    const type = readAscii4(bytes, offset + 4);
    const total = 12 + length;

    if (offset === PNG_SIGNATURE.length) {
      if (type !== "IHDR" || length < 13) {
        throw badRequest("PNG 缺少有效的 IHDR 文件头");
      }
      width = readU32BE(bytes, offset + 8);
      height = readU32BE(bytes, offset + 12);
    }

    if (!PNG_STRIPPED_CHUNKS.has(type)) {
      kept.push(bytes.subarray(offset, offset + total));
    }

    offset += total;
    if (type === "IEND") {
      sawIend = true;
      break;
    }
  }

  if (!sawIend || width === null || height === null) {
    throw badRequest("PNG 文件不完整");
  }
  assertDimensions(width, height);
  return { mimeType: "image/png", ext: "png", width, height, bytes: concatChunks(kept) };
};

const isJpegSofMarker = (marker: number): boolean =>
  marker === 0xc0 || marker === 0xc1 || marker === 0xc2;

const shouldDropJpegMarker = (marker: number): boolean => {
  // Drop APP1 (EXIF/XMP), APP3..APP13 (incl. PictureInfo, IPTC/Photoshop), APP15, and COM.
  // Keep APP0 (JFIF), APP2 (ICC), APP14 (Adobe), SOF, DHT, DQT, DRI, SOS, etc.
  if (marker === 0xfe || marker === 0xe1 || marker === 0xef) return true;
  return marker >= 0xe3 && marker <= 0xed;
};

const sanitizeJpeg = (bytes: Uint8Array): AvatarImageFormat => {
  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  let offset = 2;
  let width: number | null = null;
  let height: number | null = null;
  let sawSos = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw badRequest("JPEG 标记结构异常");
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset++;
    }
    if (offset >= bytes.length) {
      throw badRequest("JPEG 文件意外结束");
    }
    const markerStart = offset - 2;
    const marker = bytes[offset]!;
    offset++;

    if (marker === 0x00) {
      throw badRequest("JPEG 标记无效");
    }
    if (marker === 0xd9) {
      kept.push(bytes.subarray(markerStart, offset));
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(bytes.subarray(markerStart, offset));
      continue;
    }
    if (offset + 2 > bytes.length) {
      throw badRequest("JPEG 段长度缺失");
    }
    const segLen = readU16BE(bytes, offset);
    if (segLen < 2 || segLen > bytes.length - offset) {
      throw badRequest("JPEG 段长度异常");
    }
    if (isJpegSofMarker(marker)) {
      if (segLen < 7) {
        throw badRequest("JPEG SOF 段损坏");
      }
      height = readU16BE(bytes, offset + 3);
      width = readU16BE(bytes, offset + 5);
    }
    if (marker === 0xda) {
      kept.push(bytes.subarray(markerStart));
      sawSos = true;
      break;
    }
    if (!shouldDropJpegMarker(marker)) {
      kept.push(bytes.subarray(markerStart, offset + segLen));
    }
    offset += segLen;
  }

  if (!sawSos || width === null || height === null) {
    throw badRequest("JPEG 文件不完整");
  }
  assertDimensions(width, height);
  return { mimeType: "image/jpeg", ext: "jpg", width, height, bytes: concatChunks(kept) };
};

const sanitizeWebp = (bytes: Uint8Array): AvatarImageFormat => {
  const riffSize = readU32LE(bytes, 4);
  if (riffSize < 4 || riffSize > bytes.length - 8) {
    throw badRequest("WebP 容器长度异常");
  }
  const end = 8 + riffSize;
  const kept: Uint8Array[] = [];
  let offset = 12;
  let width: number | null = null;
  let height: number | null = null;
  let strippedAny = false;
  let vp8xChunk: Uint8Array | null = null;

  while (offset < end) {
    if (offset + 8 > end) {
      throw badRequest("WebP 数据块头损坏");
    }
    const fourcc = readAscii4(bytes, offset);
    const chunkSize = readU32LE(bytes, offset + 4);
    const dataOffset = offset + 8;
    if (chunkSize > end - dataOffset) {
      throw badRequest("WebP 数据块长度异常");
    }
    const pad = chunkSize & 1;
    const chunkEnd = Math.min(end, dataOffset + chunkSize + pad);

    if (fourcc === "VP8X") {
      if (chunkSize < 10) throw badRequest("WebP VP8X 数据损坏");
      width = 1 + readU24LE(bytes, dataOffset + 4);
      height = 1 + readU24LE(bytes, dataOffset + 7);
    } else if (fourcc === "VP8 " && width === null && height === null) {
      if (
        chunkSize < 10 ||
        (bytes[dataOffset]! & 0x01) !== 0 ||
        bytes[dataOffset + 3] !== 0x9d ||
        bytes[dataOffset + 4] !== 0x01 ||
        bytes[dataOffset + 5] !== 0x2a
      ) {
        throw badRequest("WebP VP8 帧头无效");
      }
      width = readU16LE(bytes, dataOffset + 6) & 0x3fff;
      height = readU16LE(bytes, dataOffset + 8) & 0x3fff;
    } else if (fourcc === "VP8L" && width === null && height === null) {
      if (chunkSize < 5 || bytes[dataOffset] !== 0x2f) {
        throw badRequest("WebP VP8L 帧头无效");
      }
      const bits = readU32LE(bytes, dataOffset + 1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    }

    if (WEBP_STRIPPED_CHUNKS.has(fourcc)) {
      strippedAny = true;
    } else {
      const slice = bytes.subarray(offset, chunkEnd);
      if (fourcc === "VP8X") {
        const copy = slice.slice();
        vp8xChunk = copy;
        kept.push(copy);
      } else if (pad === 1 && chunkEnd < dataOffset + chunkSize + pad) {
        const padded = new Uint8Array(slice.length + 1);
        padded.set(slice);
        kept.push(padded);
      } else {
        kept.push(slice);
      }
    }

    offset = dataOffset + chunkSize + pad;
  }

  if (width === null || height === null) {
    throw badRequest("WebP 文件缺少有效图像帧");
  }
  assertDimensions(width, height);

  if (strippedAny && vp8xChunk && vp8xChunk.length >= 9) {
    // Clear EXIF (bit 3) and XMP (bit 2) metadata flags in VP8X header.
    vp8xChunk[8] = vp8xChunk[8]! & ~0x0c;
  }

  let bodyLen = 4; // "WEBP"
  for (const chunk of kept) bodyLen += chunk.length;
  const header = new Uint8Array(12);
  header.set(bytes.subarray(0, 4), 0);
  writeU32LE(header, 4, bodyLen);
  header.set(bytes.subarray(8, 12), 8);

  return {
    mimeType: "image/webp",
    ext: "webp",
    width,
    height,
    bytes: concatChunks([header, ...kept]),
  };
};

export const validateAndSanitizeAvatar = (bytes: Uint8Array): AvatarImageFormat => {
  if (bytes.byteLength === 0) {
    throw badRequest("头像文件为空");
  }
  if (bytes.byteLength > MAX_AVATAR_BYTES) {
    throw badRequest("头像文件不能超过 2 MB");
  }
  if (isPng(bytes)) return sanitizePng(bytes);
  if (isJpeg(bytes)) return sanitizeJpeg(bytes);
  if (isWebp(bytes)) return sanitizeWebp(bytes);
  throw badRequest("仅支持 PNG、JPEG 或 WebP 格式头像");
};

export const uploadOwnerAvatar = async (
  db: SqliteExecutor,
  media: MediaStore,
  file: File,
  now: number,
): Promise<AvatarUploadResponse> => {
  if (file.size <= 0) {
    throw badRequest("头像文件为空");
  }
  if (file.size > MAX_AVATAR_BYTES) {
    throw badRequest("头像文件不能超过 2 MB");
  }
  const declaredMime = (file.type.split(";")[0] ?? "").trim().toLowerCase();
  const normalizedDeclared = declaredMime ? ALLOWED_DECLARED_MIMES.get(declaredMime) : undefined;
  if (declaredMime && !normalizedDeclared) {
    throw badRequest("仅支持 PNG、JPEG 或 WebP 格式头像");
  }

  const raw = new Uint8Array(await file.arrayBuffer());
  const sanitized = validateAndSanitizeAvatar(raw);
  if (normalizedDeclared && normalizedDeclared !== sanitized.mimeType) {
    throw badRequest("头像文件格式与内容不符");
  }

  const id = newId("av");
  const r2Key = `${AVATAR_KEY_PREFIX}${crypto.randomUUID()}.${sanitized.ext}`;
  await media.put(r2Key, sanitized.bytes, sanitized.mimeType);
  try {
    await db.run(
      `INSERT INTO avatar_uploads (id, r2_key, mime_type, size_bytes, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      id,
      r2Key,
      sanitized.mimeType,
      sanitized.bytes.byteLength,
      now,
    );
  } catch (error) {
    await media.delete(r2Key).catch(() => undefined);
    throw error;
  }

  return { id, avatar_url: avatarUrlForUpload(r2Key) };
};

export const validateAndResolveAvatarRef = async (
  db: SqliteExecutor,
  ref: AvatarRef,
): Promise<{ ref: AvatarRef; avatarUrl: string | null }> => {
  if (ref.kind === "preset") {
    if (!(AVATAR_PRESET_IDS as readonly string[]).includes(ref.id)) {
      throw badRequest("无效的预设头像");
    }
    return { ref: { kind: "preset", id: ref.id }, avatarUrl: null };
  }
  const row = await db.get<{ r2_key: string }>(
    `SELECT r2_key FROM avatar_uploads WHERE id = ?`,
    ref.id,
  );
  if (!row) {
    throw badRequest("头像上传记录不存在");
  }
  return {
    ref: { kind: "upload", id: ref.id },
    avatarUrl: avatarUrlForUpload(row.r2_key),
  };
};

export const cleanupUnreferencedAvatars = async (
  db: SqliteExecutor,
  media: MediaStore,
  olderThanMs: number,
  now: number,
): Promise<number> => {
  const cutoff = now - Math.max(0, olderThanMs);
  const candidates = await db.all<{ id: string; r2_key: string }>(
    `SELECT id, r2_key FROM avatar_uploads
      WHERE created_at <= ?
        AND id NOT IN (
          SELECT avatar_id FROM bot_profile
           WHERE id = 1 AND avatar_kind = 'upload' AND avatar_id IS NOT NULL
        )`,
    cutoff,
  );
  let removed = 0;
  for (const row of candidates) {
    const deleted = await db.runCounted(
      `DELETE FROM avatar_uploads
        WHERE id = ? AND created_at <= ?
          AND id NOT IN (
            SELECT avatar_id FROM bot_profile
             WHERE id = 1 AND avatar_kind = 'upload' AND avatar_id IS NOT NULL
          )`,
      row.id,
      cutoff,
    );
    if (deleted === 1) {
      await media.delete(row.r2_key).catch(() => undefined);
      removed++;
    }
  }
  return removed;
};
