import type { Context } from "hono";
import type { z } from "zod";
import { badRequest } from "../lib/errors";
import type { AppEnv } from "./types";

export const readJson = async <S extends z.ZodType>(
  c: Context<AppEnv>,
  schema: S,
): Promise<z.infer<S>> => {
  const body = await c.req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw badRequest(
      issue ? `${issue.path.join(".") || "body"}：${issue.message}` : "请求体不合法",
    );
  }
  return parsed.data;
};

export const readQuery = <S extends z.ZodType>(c: Context<AppEnv>, schema: S): z.infer<S> => {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw badRequest(
      issue ? `${issue.path.join(".") || "query"}：${issue.message}` : "查询参数不合法",
    );
  }
  return parsed.data;
};
