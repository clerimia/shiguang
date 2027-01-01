import { z } from "zod";

// 内部共享的基础校验原语，避免领域子路径与总契约之间产生循环依赖。
export const idSchema = z.string().min(1).max(128);
export const isoTimestampSchema = z.string().min(1);
export const clientEventIdSchema = z.string().min(8).max(128);
