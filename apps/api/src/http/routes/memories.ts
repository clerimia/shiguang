import { Hono } from "hono";
import {
  MEMORY_IMPORT_LIMIT,
  memoryImportOptionsSchema,
  type MemoryImportResponse,
  memorySaveSchema,
  memoryFolderNameSchema,
  memoryFolderCreateSchema,
} from "@shiguang/shared";
import { z } from "zod";
import { getHub } from "../../durable/user-hub";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { classifyImport, parseMemoryImport } from "../../services/memory-import";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

const pathQuerySchema = z.object({ path: z.string().min(1).max(200) });

export const memoryRoutes = new Hono<AppEnv>();

memoryRoutes.post("/api/memories/import", async (c) => {
  if (Number(c.req.header("content-length")) > MEMORY_IMPORT_LIMIT + 64 * 1024)
    throw badRequest("文件不能超过 10 MB");
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!form || !(file instanceof File) || form.getAll("file").length !== 1)
    throw badRequest("请选择一个文件");
  const organize = z.stringbool().safeParse(form.get("organize") ?? "true");
  if (!organize.success) throw badRequest("整理选项无效");
  const options = memoryImportOptionsSchema.safeParse({
    folder: form.get("folder") || undefined,
    organize: organize.data,
  });
  if (!options.success) throw badRequest("文件夹名称不可用");
  const { name, extension, type, text, warning } = await parseMemoryImport(file);
  const folder = options.data.folder ?? classifyImport(name, text);
  const key = `media/${c.var.targetHubId}/imports/${crypto.randomUUID()}.${extension}`;
  const hub = getHub(c.env, c.var.targetHubId);
  await c.env.MEDIA.put(key, file.stream(), { httpMetadata: { contentType: type } });
  let saved;
  try {
    saved = await hub.importMemory({ name, key, folder, text, warning });
  } catch (error) {
    await c.env.MEDIA.delete(key);
    throw error;
  }
  const result: MemoryImportResponse = {
    file: saved,
    folder,
    r2_key: key,
    extracted_chars: text.length,
    ...(warning ? { warning } : {}),
  };
  if (options.data.organize && !warning) {
    try {
      const task = await hub.organizeImport({
        name,
        path: saved.path,
        imageKey: type.startsWith("image/") ? key : null,
        automatic: !options.data.folder,
      });
      result.task_id = task.id;
      if (text.length > 14000) result.warning = "全文已保存，自动整理读取前 1.4 万字";
    } catch {
      result.warning = "文件已保存，整理任务启动失败";
    }
  }
  return c.json(result, 201);
});

memoryRoutes.get("/api/memories", async (c) => {
  const tree = await getHub(c.env, c.var.targetHubId).memoryTree();
  return c.json(tree);
});

memoryRoutes.post("/api/memories/folders", async (c) => {
  const { name } = await readJson(c, memoryFolderCreateSchema);
  if (!(await getHub(c.env, c.var.targetHubId).createFolder(name))) throw conflict("文件夹已存在");
  return c.json({ ok: true }, 201);
});

memoryRoutes.delete("/api/memories/folders/:name", async (c) => {
  const parsed = memoryFolderNameSchema.safeParse(c.req.param("name"));
  if (!parsed.success) throw badRequest("文件夹名称不可用");
  const result = await getHub(c.env, c.var.targetHubId).deleteFolder(parsed.data);
  if (result === "nonempty") throw conflict("只能删除空文件夹");
  if (result === "missing") throw notFound("文件夹不存在");
  return c.json({ ok: true });
});

memoryRoutes.get("/api/memories/file", async (c) => {
  const { path } = readQuery(c, pathQuerySchema);
  const file = await getHub(c.env, c.var.targetHubId).memoryFile(path);
  if (!file) throw notFound("记忆文件不存在");
  return c.json(file);
});

memoryRoutes.put("/api/memories/file", async (c) => {
  const body = await readJson(c, memorySaveSchema);
  const result = await getHub(c.env, c.var.targetHubId).saveMemory(body);
  if (!result.ok) {
    return c.json(
      {
        error: { code: "VERSION_CONFLICT", message: "文件已被其他操作更新" },
        file: result.conflict,
      },
      409,
    );
  }
  return c.json({ file: result.file });
});

memoryRoutes.delete("/api/memories/file", async (c) => {
  const { path } = readQuery(c, pathQuerySchema);
  if (!path.endsWith(".md")) throw badRequest("只能删除 Markdown 记忆文件");
  const ok = await getHub(c.env, c.var.targetHubId).removeMemory(path);
  return c.json({ ok });
});
