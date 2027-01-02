import { describe, expect, it } from "vitest";
import {
  MEMORY_INDEX_PATH,
  PROFILE_PATH,
  SOUL_PATH,
  assertManualCreationPath,
  assertWritablePath,
  buildMemoryImportContent,
  buildMemoryImportOrganizePrompt,
  extractMemoryImportMediaRefs,
  isProtectedMemory,
  memoryFolderOf,
  memoryImportStem,
  memoryTitleOf,
  normalizeMemoryPath,
  parseSourceAnnotation,
  resolveMemoryImportAttachmentRef,
  resolveMemoryImportPath,
  stripSourceAnnotation,
  withSourceAnnotation,
} from "./index";

const IMPORT_KEY_PATTERN = /^media\/owner\/imports\/[0-9a-f-]+\.[a-z0-9]+$/i;

describe("domains/memory/memory-rules", () => {
  it("normalizes core memory paths case-insensitively and rejects invalid paths", () => {
    expect(normalizeMemoryPath("profile.md")).toBe(PROFILE_PATH);
    expect(normalizeMemoryPath("./MEMORY.md")).toBe(MEMORY_INDEX_PATH);
    expect(normalizeMemoryPath("soul.md")).toBe(SOUL_PATH);
    expect(normalizeMemoryPath("topics\\note.md")).toBe("topics/note.md");
    expect(() => normalizeMemoryPath("../secret.md")).toThrow("记忆路径越界");
    expect(() => normalizeMemoryPath("bad:path.md")).toThrow("无效的记忆路径");
    expect(() => normalizeMemoryPath("   ")).toThrow("无效的记忆路径");
  });

  it("identifies protected core memory files", () => {
    expect(isProtectedMemory("PROFILE.md")).toBe(true);
    expect(isProtectedMemory("memory.md")).toBe(true);
    expect(isProtectedMemory("./SOUL.md")).toBe(true);
    expect(isProtectedMemory("topics/PROFILE.md")).toBe(false);
    expect(isProtectedMemory("topics/notes.md")).toBe(false);
  });

  it("enforces writable path and manual creation boundaries", () => {
    expect(() => assertWritablePath(SOUL_PATH, "user")).toThrow("人格只能由主人在设置中保存");
    expect(() => assertWritablePath("vault/key.md", "user")).toThrow("不能修改此路径");
    expect(() => assertWritablePath("topics/%2e%2e/a.md", "user")).toThrow("不能修改此路径");
    expect(() => assertWritablePath("instructions/sys.md", "agent")).toThrow("不能修改此路径");
    expect(() => assertWritablePath("instructions/sys.md", "user")).not.toThrow();
    expect(() => assertWritablePath("topics/a.md", "agent")).not.toThrow();

    expect(() => assertManualCreationPath("topics/note.md")).not.toThrow();
    expect(() => assertManualCreationPath("topics//note.md")).toThrow("请在主题文件夹中新建文件");
    expect(() => assertManualCreationPath("topics/./note.md")).toThrow("请在主题文件夹中新建文件");
    expect(() => assertManualCreationPath("topics/%2e/note.md")).toThrow(
      "请在主题文件夹中新建文件",
    );
  });

  it("round-trips source annotations and strips old annotation lines", () => {
    const now = Date.UTC(2027, 0, 2, 1, 2, 3);
    const annotated = withSourceAnnotation("# Title\n\nBody\n", "agent", "run_123", now);
    expect(stripSourceAnnotation(annotated)).toBe("# Title\n\nBody");
    expect(parseSourceAnnotation(annotated)).toEqual({
      actor: "agent",
      run_id: "run_123",
      at: new Date(now).toISOString(),
    });
    expect(parseSourceAnnotation("no annotation")).toBeNull();
    expect(memoryFolderOf("topics/sub/note.md")).toBe("topics/sub");
    expect(memoryFolderOf("MEMORY.md")).toBe("");
    expect(memoryTitleOf("topics/my-note.md", "# Custom Title\nbody")).toBe("Custom Title");
    expect(memoryTitleOf("topics/my-note.md", "plain body")).toBe("my-note");
  });

  it("sanitizes memory import stems, deduplicates paths, and formats content", () => {
    expect(memoryImportStem("My Note (2027)!.pdf")).toBe("My-Note-2027-");
    expect(memoryImportStem("!!!.txt")).toBe("-");
    expect(memoryImportStem(".hidden")).toBe("文件");

    const existing = new Set(["导入/note.md", "导入/note-2.md"]);
    expect(resolveMemoryImportPath("导入", "note", existing)).toBe("导入/note-3.md");
    expect(resolveMemoryImportPath("导入", "fresh", existing)).toBe("导入/fresh.md");

    const key = "media/owner/imports/00000000-0000-0000-0000-000000000001.pdf";
    expect(buildMemoryImportContent("extracted", "ignored warning", key)).toBe(
      `extracted\n\n[下载原件](/api/media/${key})`,
    );
    expect(buildMemoryImportContent("", "empty pdf", key)).toBe(
      `empty pdf\n\n[下载原件](/api/media/${key})`,
    );
  });

  it("extracts valid import media refs and validates recovery bindings", () => {
    const validKey = "media/owner/imports/00000000-0000-0000-0000-000000000001.png";
    const content = `text\n[下载原件](/api/media/${validKey})\n[其他](/api/media/media/other/file.png)`;
    expect(extractMemoryImportMediaRefs(content, IMPORT_KEY_PATTERN)).toEqual([validKey]);

    expect(
      resolveMemoryImportAttachmentRef({
        path: "导入/note.md",
        runRefs: [validKey],
        taskRefs: [],
        keyPattern: IMPORT_KEY_PATTERN,
      }),
    ).toEqual({ safePath: "导入/note.md", refs: [validKey] });

    expect(
      resolveMemoryImportAttachmentRef({
        path: "导入/note.md",
        runRefs: [],
        taskRefs: [validKey],
        keyPattern: IMPORT_KEY_PATTERN,
      }),
    ).toEqual({ safePath: "导入/note.md", refs: [validKey] });

    expect(() =>
      resolveMemoryImportAttachmentRef({
        path: null,
        runRefs: [validKey],
        taskRefs: [],
        keyPattern: IMPORT_KEY_PATTERN,
      }),
    ).toThrow("导入原件引用缺失，整理任务已拒绝");

    expect(() =>
      resolveMemoryImportAttachmentRef({
        path: "导入/note.md",
        runRefs: ["bad/key.png"],
        taskRefs: [],
        keyPattern: IMPORT_KEY_PATTERN,
      }),
    ).toThrow("导入原件引用缺失，整理任务已拒绝");

    expect(() =>
      resolveMemoryImportAttachmentRef({
        path: "导入\\note.md",
        runRefs: [validKey],
        taskRefs: [],
        keyPattern: IMPORT_KEY_PATTERN,
      }),
    ).toThrow("导入笔记路径无效，整理任务已拒绝");
  });

  it("builds organize prompt for automatic and explicit folders", () => {
    const autoPrompt = buildMemoryImportOrganizePrompt({
      path: "导入/note.md",
      imageKey: "media/owner/imports/00000000-0000-0000-0000-000000000001.png",
      automatic: true,
    });
    expect(autoPrompt).toContain("识别随附图片中的事实。");
    expect(autoPrompt).toContain("用 memory_list 选择或创建合适的主题目录。");

    const folderPrompt = buildMemoryImportOrganizePrompt({
      path: "项目/plan.md",
      imageKey: null,
      automatic: false,
    });
    expect(folderPrompt).not.toContain("识别随附图片中的事实。");
    expect(folderPrompt).toContain("将整理结果写入 项目 目录。");
  });
});
