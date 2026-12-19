import { badRequest, forbidden } from "../lib/errors";

export const IMAGE_KEY_PATTERN =
  /^media\/(u_[A-Za-z0-9_-]{21})\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpg|webp|gif)$/;

export const IMPORT_KEY_PATTERN =
  /^media\/(u_[A-Za-z0-9_-]{21})\/imports\/[0-9a-f-]{36}\.(?:md|txt|pdf|docx|png|jpe?g|webp|gif)$/;

export function assertMemberImage(key: string, memberId: string) {
  const match = IMAGE_KEY_PATTERN.exec(key);
  if (!match) throw badRequest("媒体 key 不合法");
  if (match[1] !== memberId) throw forbidden("不能访问其他成员的图片");
}

export interface MediaStore {
  put(key: string, body: ReadableStream, contentType: string): Promise<void>;
  get(key: string): Promise<{ body: ReadableStream; contentType: string; etag: string } | null>;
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
});
