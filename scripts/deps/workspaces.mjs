import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { TextDecoder } from "node:util";
import ts from "typescript";
import { classifyExclusion, DEFAULT_WORKSPACES, hasGeneratedHeaderMarker } from "../check-size.mjs";

const posix = (name) => name.split(path.sep).join("/");
const read = (file) => new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));

function compilerOptions(file) {
  const config = ts.readConfigFile(file, read);
  if (config.error)
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  // 文件发现由检查器负责，不能让 tsconfig 的 exclude 缩小必查范围。
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    { ...ts.sys, readDirectory: () => [] },
    path.dirname(file),
  );
  const error = parsed.errors.find((item) => item.code !== 18003);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  return parsed.options;
}

export function loadWorkspaces(root) {
  const files = new Map();
  const generated = [];
  const workspaces = [];
  function walk(dir, workspace) {
    const entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    for (const entry of entries) {
      const source = `${dir}/${entry.name}`;
      const category = classifyExclusion(source, workspace.dir)?.category;
      if (category === "build_or_deps") continue;
      if (entry.isSymbolicLink()) throw new Error(`不跟随源码符号链接 ${source}`);
      if (entry.isDirectory()) {
        walk(source, workspace);
        continue;
      }
      if (!/\.tsx?$/i.test(source) || ![undefined, "test", "generated"].includes(category))
        continue;
      const text = read(path.join(root, source));
      // 规模工具先识别测试。单查文件名，避免测试目录掩盖已知的生成声明。
      if (
        category === "generated" ||
        (category === "test" && classifyExclusion(entry.name, null)?.category === "generated") ||
        source.includes("/generated/") ||
        hasGeneratedHeaderMarker(text)
      ) {
        generated.push(source);
        continue;
      }
      const scope = category === "test" ? "test" : "production";
      workspace[scope]++;
      files.set(source, { workspace, scope, text });
    }
  }
  for (const dir of DEFAULT_WORKSPACES) {
    const { name, exports } = JSON.parse(read(path.join(root, dir, "package.json")));
    if (name !== `@shiguang/${path.basename(dir)}`)
      throw new Error(`缺少预期的 workspace 包名 ${dir}`);
    const options = compilerOptions(path.join(root, dir, "tsconfig.json"));
    const workspace = { dir, name, exports, options, production: 0, test: 0 };
    workspaces.push(workspace);
    walk(dir, workspace);
    if (!workspace.production) throw new Error(`缺少生产源码 ${dir}/src`);
  }
  if (fs.readdirSync(root).includes("e2e")) {
    const workspace = { dir: "e2e", options: {}, production: 0, test: 0 };
    walk("e2e", workspace);
    workspaces.push(workspace);
  }
  return { files, workspaces, generated: generated.sort() };
}

function matchesAlias(paths, name) {
  return Object.keys(paths ?? {}).some((key) => {
    const [prefix, suffix] = key.split("*");
    return suffix === undefined ? name === key : name.startsWith(prefix) && name.endsWith(suffix);
  });
}

// 子路径是否声明与磁盘文件是否存在分开判断。先匹配精确键，再匹配最具体的通配符。
function exportedPath(exports, subpath, conditions) {
  if (!exports) return undefined;
  const keys = Object.keys(exports);
  let entry = exports;
  let capture;
  if (keys.some((key) => key.startsWith("."))) {
    const pattern = keys
      .filter((key) => key.includes("*") && matchesAlias({ [key]: true }, subpath))
      .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length)[0];
    if (Object.hasOwn(exports, subpath)) entry = exports[subpath];
    else if (pattern) {
      const [prefix, suffix] = pattern.split("*");
      capture = subpath.slice(prefix.length, subpath.length - suffix.length);
      entry = exports[pattern];
    } else return undefined;
  } else if (subpath !== ".") return undefined;

  // 条件对象按声明顺序选分支。不能因选中的文件缺失而改走 default。
  function select(value) {
    if (value === null || typeof value === "string") return value;
    for (const [key, branch] of Object.entries(value)) {
      if (!Array.isArray(value) && !conditions.has(key)) continue;
      const match = select(branch);
      if (match !== undefined) return match;
    }
  }
  const selected = select(entry);
  if (selected === null) return undefined;
  if (!selected?.startsWith("./")) throw new Error(`没有有效的导出目标 ${subpath}`);
  const target = capture === undefined ? selected : selected.replaceAll("*", () => capture);
  if (target.split("/").includes("..")) throw new Error(`导出目标越出包目录 ${subpath}`);
  return target;
}

// paths 与包名可以重合。只接受实际命中的本地映射，避免把包自引用或安装链接当成别名。
function resolvePackageAlias(specifier, importer, options, mode, manifest) {
  const host = {
    ...ts.sys,
    fileExists: (file) => path.resolve(file) !== manifest && ts.sys.fileExists(file),
  };
  const result = ts.resolveModuleName(
    specifier,
    importer,
    options,
    host,
    undefined,
    undefined,
    mode,
  ).resolvedModule;
  return result?.isExternalLibraryImport ? undefined : result?.resolvedFileName;
}

// exports 已选定文件。显式 TS 路径必须精确存在，JS 路径允许 TS 扩展名替换，禁止目录回退。
function resolveExportFile(candidate, importer, options) {
  if (/\.[cm]?tsx?$/.test(candidate)) {
    if (options.noDtsResolution && /\.d\.[cm]?ts$/.test(candidate)) return undefined;
    return ts.sys.fileExists(candidate) ? candidate : undefined;
  }
  return ts.resolveModuleName(
    candidate,
    importer,
    {
      ...options,
      paths: undefined,
      rootDirs: undefined,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    },
    ts.sys,
    undefined,
    undefined,
    ts.ModuleKind.ESNext,
  ).resolvedModule?.resolvedFileName;
}

export function createResolver(root, workspaces, paths) {
  const packages = workspaces.filter((w) => w.name);
  // TypeScript 会把损坏的 package.json 当成空对象，不能据此静默切换到 require。
  const packageHost = {
    fileExists: ts.sys.fileExists,
    readFile(file) {
      const text = read(file);
      try {
        JSON.parse(text);
      } catch {
        throw new Error(`包配置无法解析 ${posix(path.relative(root, file))}`);
      }
      return text;
    },
  };
  // Windows 接受错误大小写，但图节点使用遍历时的真实拼写。
  const canonical = new Map(paths.map((file) => [file.toLowerCase(), file]));
  const exact = new Set(paths);
  return (edge, workspace) => {
    const { source, specifier } = edge;
    if (isBuiltin(specifier) || specifier.startsWith("cloudflare:"))
      return { target: specifier, resolution: "builtin" };
    const pkg = packages.find((w) => specifier === w.name || specifier.startsWith(`${w.name}/`));
    const alias = matchesAlias(workspace.options.paths, specifier);
    const local = specifier.startsWith(".") || path.isAbsolute(specifier);
    if (!pkg && !local && !alias) return { target: specifier, resolution: "external" };
    if (/\.(css|svg|png|jpg|webp|woff2?|json)(\?.*)?$/i.test(specifier) && !pkg)
      return { target: specifier, resolution: "asset" };
    const importer = path.join(root, source);
    const options = { ...workspace.options, noDtsResolution: edge.kind !== "type" };
    // NodeNext 由引用文件所在的包决定静态加载方式，动态 import() 在 CommonJS 中仍走 import。
    const nodeResolution = [
      ts.ModuleResolutionKind.NodeNext,
      ts.ModuleResolutionKind.Node16,
    ].includes(ts.getEmitModuleResolutionKind(options));
    const usesRequire =
      edge.syntax === "import-equals" ||
      (pkg &&
        nodeResolution &&
        edge.syntax !== "dynamic" &&
        ts.getImpliedNodeFormatForFile(posix(importer), undefined, packageHost, options) ===
          ts.ModuleKind.CommonJS);
    const condition = edge.resolutionMode ?? (usesRequire ? "require" : "import");
    const mode = condition === "require" ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext;
    const resolve = (name) =>
      ts.resolveModuleName(
        name,
        importer,
        options,
        ts.sys,
        undefined,
        undefined,
        edge.resolutionMode ? mode : undefined,
      ).resolvedModule?.resolvedFileName;
    let file;
    let resolution = alias ? "alias" : "path";
    if (!pkg) file = resolve(specifier);
    else if (alias) {
      file = resolvePackageAlias(
        specifier,
        importer,
        options,
        mode,
        path.join(root, workspace.dir, "package.json"),
      );
    }
    if (pkg && !file) {
      const subpath = `.${specifier.slice(pkg.name.length)}`;
      const conditions = new Set(["default", condition, ...(options.customConditions ?? [])]);
      if (edge.kind === "type") conditions.add("types");
      if (nodeResolution) conditions.add("node");
      const entry = exportedPath(pkg.exports, subpath, conditions);
      if (entry) {
        file = resolveExportFile(path.join(root, pkg.dir, entry), importer, options);
        if (!file) throw new Error(`公开入口无法解析 ${specifier} → ${entry}`);
        resolution = "public";
      } else {
        if (workspace === pkg) throw new Error(`无法解析本包自引用 ${specifier}`);
        resolution = "private";
        if (subpath !== "." && !subpath.split("/").includes(".."))
          file = resolve(path.join(root, pkg.dir, subpath));
        if (!file) return { target: specifier, resolution, targetWorkspace: pkg.dir };
      }
    }
    if (!file) throw new Error(`无法解析本地目标 ${specifier}`);
    const target = posix(path.relative(root, file));
    const actual = canonical.get(target.toLowerCase());
    if (actual && !exact.has(target)) throw new Error(`路径大小写不一致 ${target} → ${actual}`);
    const targetWorkspace = packages.find((w) => target.startsWith(`${w.dir}/`))?.dir;
    return { target, resolution, targetWorkspace };
  };
}
