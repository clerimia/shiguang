import { MEMORY_IMPORT_TYPES, memoryImportFileSchema } from "@shiguang/shared";
import { unzipSync } from "fflate";
import { SaxesParser } from "saxes";
import { ApiError, badRequest } from "../lib/errors";

const decode = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
const MAX_CHARS = 180_000;

const readDocx = (bytes: Uint8Array) => {
  const path = "word/document.xml";
  let found = false;
  const xml = unzipSync(bytes, {
    filter(entry) {
      if (entry.name !== path) return false;
      if (found || entry.originalSize > 4 * 1024 * 1024)
        throw badRequest("DOCX 正文过大或格式异常");
      found = true;
      return true;
    },
  })[path];
  if (!xml) throw badRequest("无法读取 DOCX 正文");
  let text = "";
  let inText = false;
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", () => {
    throw badRequest("DOCX 格式异常");
  });
  parser.on("opentag", ({ local }) => {
    if (local === "t") inText = true;
    if (local === "tab") text += "\t";
    if (local === "br" || local === "cr") text += "\n";
  });
  parser.on("text", (value) => {
    if (inText) text += value;
  });
  parser.on("closetag", ({ local }) => {
    if (local === "t") inText = false;
    if (local === "p") text += "\n";
  });
  parser.write(decode(xml)).close();
  return text;
};

const readPdf = async (bytes: Uint8Array) => {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(bytes, { verbosity: 0 });
  try {
    if (pdf.numPages > 100) throw badRequest("PDF 请拆分为每份 100 页以内");
    return (await extractText(pdf, { mergePages: true })).text;
  } finally {
    await pdf.loadingTask.destroy();
  }
};

const isImage = (bytes: Uint8Array, type: string) => {
  const header = String.fromCharCode(...bytes.subarray(0, 12));
  switch (type) {
    case "image/jpeg":
      return header.startsWith("\xff\xd8\xff");
    case "image/png":
      return header.startsWith("\x89PNG\r\n\x1a\n");
    case "image/gif":
      return /^GIF8[79]a/.test(header);
    case "image/webp":
      return header.startsWith("RIFF") && header.endsWith("WEBP");
    default:
      return false;
  }
};

export const parseMemoryImport = async (file: File) => {
  const parsed = memoryImportFileSchema.safeParse(file);
  if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message);
  const { name } = parsed.data;
  const extension = name.split(".").pop()!.toLowerCase() as keyof typeof MEMORY_IMPORT_TYPES;
  const type = MEMORY_IMPORT_TYPES[extension];
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = "";
  let warning: string | undefined;
  try {
    if (type.startsWith("image/")) {
      if (!isImage(bytes, type)) throw badRequest("图片格式与扩展名不符");
    } else if (extension === "pdf") {
      text = await readPdf(bytes);
      if (!text.trim()) warning = "PDF 未提取到文字，已保存原件。扫描件请先识别文字。";
    } else if (extension === "docx") {
      text = readDocx(bytes);
      if (!text.trim()) warning = "DOCX 未提取到文字，已保存原件";
    } else {
      text = decode(bytes);
      if (!text.trim() || text.includes("\0")) throw badRequest("请选择有正文的 UTF-8 文本");
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw badRequest("无法解析文件，请检查格式、编码或加密状态");
  }
  text = text.trim();
  if (text.length > MAX_CHARS) throw badRequest("正文超过 18 万字，请拆分后导入");
  return { name, extension, type, text, warning };
};

export const classifyImport = (name: string, text: string) => {
  const sample = name + "\n" + text.slice(0, 2000);
  if (/项目|课题|论文|毕业设计|project/i.test(sample)) return "项目";
  if (/偏好|喜欢|习惯|爱好|忌口/.test(sample)) return "偏好";
  if (/家人|朋友|同事|联系人/.test(sample)) return "人际关系";
  if (/旅行|旅游|行程/.test(sample)) return "旅行";
  return "导入";
};
