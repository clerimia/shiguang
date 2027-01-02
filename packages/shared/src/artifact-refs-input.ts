import { artifactRefsSchema } from "./artifacts";

// 请求入参最多携带 20 个交付引用；输出集合不设此上限，避免截断单次运行发布的版本列表。
export const inputArtifactRefsSchema = artifactRefsSchema.max(20);
