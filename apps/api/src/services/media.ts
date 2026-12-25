import { badRequest } from "../lib/errors";

export const IMAGE_KEY_PATTERN =
  /^media\/owner\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpg|webp|gif)$/;

export const IMPORT_KEY_PATTERN =
  /^media\/owner\/imports\/[0-9a-f-]{36}\.(?:md|txt|pdf|docx|png|jpe?g|webp|gif)$/;

export const ARTIFACT_KEY_PATTERN = /^artifacts\/[A-Za-z0-9_-]+\/v[1-9]\d*$/;

export function assertOwnerImage(key: string) {
  if (!IMAGE_KEY_PATTERN.test(key)) throw badRequest("媒体 key 不合法");
}

export interface MediaStore {
  put(key: string, body: ReadableStream | ArrayBuffer | Uint8Array | string, contentType: string): Promise<void>;
  get(key: string): Promise<{ body: ReadableStream; contentType: string; etag: string } | null>;
  delete(key: string): Promise<void>;
}

export const r2MediaStore = (bucket: R2Bucket): MediaStore => ({
  async put(key, body, contentType) {
    await bucket.put(key, body, { httpMetadata: { contentType } });
  },
  async get(key) {
    const object = await bucket.get(key);
    return (
      object && {
        body: object.body,
        contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
        etag: object.httpEtag,
      }
    );
  },
  async delete(key) {
    await bucket.delete(key);
  },
});
