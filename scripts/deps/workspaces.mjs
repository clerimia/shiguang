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
      if (category === "generated" || hasGeneratedHeaderMarker(text)) {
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

export function createResolver(root, workspaces) {
  const packages = workspaces.filter((w) => w.name);
  // 在合成工程、未安装链接的 Machine 里也按同一份 package.json exports 解析。
  // 只虚拟本仓库的 workspace 链接，条件导出、通配符和扩展名替换交由 TS 处理。
  function redirect(file) {
    const name = file.replaceAll("\\", "/").split("/node_modules/").at(1);
    if (!name) return file;
    const pkg = packages.find((w) => name === w.name || name.startsWith(`${w.name}/`));
    return pkg ? path.join(root, pkg.dir, name.slice(pkg.name.length)) : file;
  }
  const host = {
    fileExists: (file) => ts.sys.fileExists(redirect(file)),
    readFile: (file) => ts.sys.readFile(redirect(file)),
    directoryExists: (dir) => /\/node_modules$/.test(dir) || ts.sys.directoryExists(redirect(dir)),
  };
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
    const resolve = (name, options, mode) =>
      ts.resolveModuleName(name, importer, options, host, undefined, undefined, mode).resolvedModule
        ?.resolvedFileName;
    // Machine 使用 NodeNext，普通 ESM 引用应走 import 条件，不能误选 require。
    const importMode =
      edge.syntax === "import-equals" ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext;
    const options = pkg
      ? {
          ...workspace.options,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          resolvePackageJsonExports: true,
          preserveSymlinks: true,
        }
      : workspace.options;
    let file = resolve(specifier, options, pkg ? importMode : undefined);
    let resolution = alias ? "alias" : "path";
    if (pkg) {
      // 包名存在但子路径未公开时仍须保留违规边，不能当成第三方依赖丢弃。
      if (
        file &&
        pkg.exports &&
        (file.replaceAll("\\", "/").includes(`/node_modules/${pkg.name}/`) ||
          (workspace === pkg && !alias))
      ) {
        resolution = "public";
      } else {
        resolution = "private";
        const subpath = specifier.slice(pkg.name.length + 1);
        const base = path.join(root, pkg.dir);
        file ??=
          resolve(path.join(base, subpath || "src/index"), workspace.options) ??
          resolve(path.join(base, "src", subpath), workspace.options);
        if (!file) return { target: specifier, resolution, targetWorkspace: pkg.dir };
      }
    }
    if (!file) throw new Error(`无法解析本地目标 ${specifier}`);
    const target = posix(path.relative(root, redirect(file)));
    const targetWorkspace = packages.find((w) => target.startsWith(`${w.dir}/`))?.dir;
    return { target, resolution, targetWorkspace };
  };
}
