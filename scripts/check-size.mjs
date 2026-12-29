import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export const SCHEMA_VERSION = "1.0.0";
export const TOOL_NAME = "check-size";

export const DEFAULT_WORKSPACES = ["apps/web", "apps/api", "apps/machine", "packages/shared"];

export const SIZE_THRESHOLDS = Object.freeze({
  normalMax: 600,
  warnMax: 800,
  blockNewMax: 1000,
});

export const EXIT_CODES = Object.freeze({
  OK: 0,
  OVER_LIMIT: 1,
  ERROR: 2,
});

export const RULES = Object.freeze({
  SIZE_OK: Object.freeze({
    ruleId: "SIZE_OK",
    tier: "normal",
    level: "normal",
    label: "正常 (<=600)",
    suggestedAction: "维持职责内聚，不触发规模提醒",
  }),
  SIZE_WARN_601_800: Object.freeze({
    ruleId: "SIZE_WARN_601_800",
    tier: "warn",
    level: "warn",
    label: "提醒 (601-800)",
    suggestedAction: "提醒：修改该文件时评估按职责拆分的时机",
  }),
  SIZE_BLOCK_NEW_801_1000: Object.freeze({
    ruleId: "SIZE_BLOCK_NEW_801_1000",
    tier: "block_new",
    level: "over_limit",
    label: "默认拦截新增 (801-1000)",
    suggestedAction: "默认拦截新增违规；存量文件仅允许维持或收缩，不得跨档恶化",
  }),
  SIZE_PRIORITY_GT_1000: Object.freeze({
    ruleId: "SIZE_PRIORITY_GT_1000",
    tier: "priority_remediation",
    level: "over_limit",
    label: "重点治理 (>1000)",
    suggestedAction: "重点治理：原则上禁止新增，须按所属领域排期拆分或登记有期限例外",
  }),
});

export const EXCLUSION_CATEGORIES = Object.freeze([
  "test",
  "generated",
  "config",
  "go",
  "build_or_deps",
  "declaration",
  "non_target_language",
  "outside_src",
]);

const SKIP_DIRS = new Set(["node_modules", "dist", ".wrangler", "coverage", ".git", ".claude"]);
const TEST_DIR_NAMES = new Set(["test", "tests", "__tests__", "e2e"]);
const TEST_FILE_PATTERN = /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/i;
const CONFIG_FILE_PATTERN = /\.config\.(ts|tsx)$/i;
const DECLARATION_PATTERN = /\.d\.(ts|tsx|mts|cts)$/i;
const TARGET_SOURCE_PATTERN = /\.(ts|tsx)$/i;

const HOTSPOT_LIMIT = 15;

export const COMPLEXITY_DEFINITIONS = Object.freeze({
  mode: "report_only",
  hardBlocking: false,
  functionNodes: [
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunction",
    "MethodDeclaration",
    "GetAccessorDeclaration",
    "SetAccessorDeclaration",
    "ConstructorDeclaration",
  ],
  functionLines: "1-indexed inclusive physical line span (endLine - startLine + 1)",
  componentRule:
    "PascalCase function name (/^[A-Z]/) whose direct body contains JSX (supports memo/forwardRef wrappers)",
  hookRule: "Function name matching /^use[A-Z0-9]/ (excluding React components)",
  parameterCount: "node.parameters.length excluding explicit TypeScript `this` parameter",
  nestingControlFlowNodes: [
    "IfStatement (else-if does not add extra depth)",
    "ForStatement",
    "ForInStatement",
    "ForOfStatement",
    "WhileStatement",
    "DoStatement",
    "SwitchStatement",
    "TryStatement",
  ],
  nestedFunctionScope: "Inner functions reset nesting depth and are counted independently",
});

function toPosixPath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function normalizeDisplayPath(rootDir, targetPath) {
  if (!targetPath) return "(unknown)";
  const rel = path.relative(rootDir, targetPath);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return toPosixPath(rel);
  }
  return path.basename(targetPath);
}

/**
 * Count physical lines per docs/engineering/STANDARDS.md §4.1:
 * - Includes comments and blank lines.
 * - Normalizes CRLF and CR to LF.
 * - A single trailing newline does not add an extra line.
 * - Empty string has 0 lines.
 */
export function countPhysicalLines(content) {
  if (content.length === 0) return 0;
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.split("\n").length;
}

export function classifyLineCount(lines) {
  if (!Number.isInteger(lines) || lines < 0) {
    throw new Error(`Invalid line count: ${String(lines)}`);
  }
  if (lines <= SIZE_THRESHOLDS.normalMax) return RULES.SIZE_OK;
  if (lines <= SIZE_THRESHOLDS.warnMax) return RULES.SIZE_WARN_601_800;
  if (lines <= SIZE_THRESHOLDS.blockNewMax) return RULES.SIZE_BLOCK_NEW_801_1000;
  return RULES.SIZE_PRIORITY_GT_1000;
}

/**
 * Classify whether a workspace-relative or repo-relative POSIX path is excluded
 * from the production TS/TSX size budget. Returns null if included as production source.
 */
export function classifyExclusion(posixRelPath, workspace) {
  const segments = posixRelPath.split("/");
  const fileName = segments[segments.length - 1] ?? "";

  if (segments.some((seg) => SKIP_DIRS.has(seg))) {
    return {
      category: "build_or_deps",
      reason: "build output, dependency, or tool cache directory",
    };
  }

  if (fileName.endsWith(".go")) {
    return {
      category: "go",
      reason: "Go source file (governed separately from TS/TSX budget)",
    };
  }

  if (DECLARATION_PATTERN.test(fileName)) {
    return {
      category: "declaration",
      reason: "TypeScript declaration file (.d.ts/.d.tsx/.d.mts/.d.cts)",
    };
  }

  if (segments.some((seg) => TEST_DIR_NAMES.has(seg)) || TEST_FILE_PATTERN.test(fileName)) {
    return {
      category: "test",
      reason: "test file or test directory (test/tests/__tests__/e2e/*.test.*/*.spec.*)",
    };
  }

  if (workspace === null) {
    if (segments.length === 1 && CONFIG_FILE_PATTERN.test(fileName)) {
      return {
        category: "config",
        reason: "repository root config file (*.config.{ts,tsx})",
      };
    }
    return {
      category: "non_target_language",
      reason: "outside production workspace src/",
    };
  }

  const wsPrefix = `${workspace}/`;
  const insideWorkspace = posixRelPath.startsWith(wsPrefix)
    ? posixRelPath.slice(wsPrefix.length)
    : posixRelPath;
  const wsSegments = insideWorkspace.split("/");

  if (wsSegments.length === 1 && CONFIG_FILE_PATTERN.test(fileName)) {
    return {
      category: "config",
      reason: "workspace root config file (*.config.{ts,tsx})",
    };
  }

  if (wsSegments[0] !== "src") {
    if (TARGET_SOURCE_PATTERN.test(fileName)) {
      return {
        category: "outside_src",
        reason: "TS/TSX file outside workspace src/",
      };
    }
    return {
      category: "non_target_language",
      reason: "non-TS/TSX file outside workspace src/",
    };
  }

  if (wsSegments.slice(1, -1).includes("generated")) {
    return {
      category: "generated",
      reason: "generated source directory under src/generated/",
    };
  }

  if (!TARGET_SOURCE_PATTERN.test(fileName)) {
    return {
      category: "non_target_language",
      reason: "non-TS/TSX file inside workspace src/",
    };
  }

  return null;
}

function isFunctionLikeNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function isJsxNode(node) {
  return ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node);
}

function isControlFlowNode(node) {
  return (
    ts.isIfStatement(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isSwitchStatement(node) ||
    ts.isTryStatement(node)
  );
}

function isReactHocCall(node) {
  if (!ts.isCallExpression(node)) return false;
  const expr = node.expression;
  if (ts.isIdentifier(expr)) {
    return expr.text === "memo" || expr.text === "forwardRef";
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    return (
      expr.expression.text === "React" &&
      (expr.name.text === "memo" || expr.name.text === "forwardRef")
    );
  }
  return false;
}

function resolveFunctionName(node) {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if ("name" in node && node.name) {
    if (
      ts.isIdentifier(node.name) ||
      ts.isStringLiteral(node.name) ||
      ts.isNumericLiteral(node.name)
    ) {
      return node.name.text;
    }
    if (ts.isPrivateIdentifier(node.name)) {
      return node.name.text;
    }
    return node.name.getText();
  }

  let current = node.parent;
  while (current && isReactHocCall(current)) {
    current = current.parent;
  }

  if (current) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) {
      return current.name.text;
    }
    if (ts.isPropertyAssignment(current)) {
      if (ts.isIdentifier(current.name) || ts.isStringLiteral(current.name)) {
        return current.name.text;
      }
    }
    if (ts.isExportAssignment(current)) {
      return "default";
    }
  }

  return "<anonymous>";
}

function countParameters(node) {
  let count = 0;
  for (const param of node.parameters) {
    if (ts.isIdentifier(param.name) && param.name.text === "this") continue;
    count += 1;
  }
  return count;
}

function measureFunctionBody(body) {
  let maxDepth = 0;
  let containsJsx = false;

  function visit(node, depth) {
    if (isFunctionLikeNode(node)) {
      // Inner functions are measured independently so outer nesting does not absorb inner scopes.
      return;
    }

    if (!containsJsx && isJsxNode(node)) {
      containsJsx = true;
    }

    let nextDepth = depth;
    if (isControlFlowNode(node)) {
      const isElseIf =
        ts.isIfStatement(node) &&
        node.parent &&
        ts.isIfStatement(node.parent) &&
        node.parent.elseStatement === node;
      if (!isElseIf) {
        nextDepth = depth + 1;
        if (nextDepth > maxDepth) {
          maxDepth = nextDepth;
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextDepth));
  }

  visit(body, 0);
  return { maxDepth, containsJsx };
}

function formatParseDiagnostics(sourceFile, displayPath) {
  const diagnostics = sourceFile.parseDiagnostics ?? [];
  return diagnostics.map((diag) => {
    const start = typeof diag.start === "number" ? diag.start : 0;
    const pos = sourceFile.getLineAndCharacterOfPosition(start);
    return {
      code: "PARSE_ERROR",
      path: displayPath,
      line: pos.line + 1,
      column: pos.character + 1,
      tsCode: diag.code,
      message: ts.flattenDiagnosticMessageText(diag.messageText, "\n"),
    };
  });
}

/**
 * Parse a TS/TSX file via the TypeScript Compiler API and collect report-only AST metrics.
 * Returns { parseErrors, metrics, records }.
 */
export function analyzeAstComplexity(displayPath, content, workspace) {
  const isTsx = displayPath.toLowerCase().endsWith(".tsx");
  const sourceFile = ts.createSourceFile(
    displayPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    isTsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const parseErrors = formatParseDiagnostics(sourceFile, displayPath);
  const records = [];

  function visit(node) {
    if (isFunctionLikeNode(node) && node.body) {
      const startPos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      const endPos = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
      const startLine = startPos.line + 1;
      const endLine = endPos.line + 1;
      const lines = endLine - startLine + 1;
      const name = resolveFunctionName(node);
      const paramCount = countParameters(node);
      const { maxDepth, containsJsx } = measureFunctionBody(node.body);

      const isComponent = /^[A-Z]/.test(name) && containsJsx;
      const isHook = !isComponent && /^use[A-Z0-9]/.test(name);

      records.push({
        path: displayPath,
        workspace,
        name,
        startLine,
        endLine,
        lines,
        paramCount,
        maxNestingDepth: maxDepth,
        isComponent,
        isHook,
      });
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  let maxFunctionLines = 0;
  let maxComponentLines = 0;
  let maxHookLines = 0;
  let maxParams = 0;
  let maxNestingDepth = 0;
  let componentCount = 0;
  let hookCount = 0;

  for (const rec of records) {
    if (rec.lines > maxFunctionLines) maxFunctionLines = rec.lines;
    if (rec.paramCount > maxParams) maxParams = rec.paramCount;
    if (rec.maxNestingDepth > maxNestingDepth) maxNestingDepth = rec.maxNestingDepth;
    if (rec.isComponent) {
      componentCount += 1;
      if (rec.lines > maxComponentLines) maxComponentLines = rec.lines;
    }
    if (rec.isHook) {
      hookCount += 1;
      if (rec.lines > maxHookLines) maxHookLines = rec.lines;
    }
  }

  return {
    parseErrors,
    metrics: {
      functionCount: records.length,
      componentCount,
      hookCount,
      maxFunctionLines,
      maxComponentLines,
      maxHookLines,
      maxParams,
      maxNestingDepth,
    },
    records,
  };
}

function emptyExclusionsByCategory() {
  return Object.fromEntries(EXCLUSION_CATEGORIES.map((cat) => [cat, 0]));
}

function sortHotspots(items, metricKey) {
  return [...items]
    .sort((a, b) => {
      if (b[metricKey] !== a[metricKey]) return b[metricKey] - a[metricKey];
      const pathCmp = compareStrings(a.path, b.path);
      if (pathCmp !== 0) return pathCmp;
      return a.startLine - b.startLine;
    })
    .slice(0, HOTSPOT_LIMIT);
}

function buildComplexitySummary(allRecords) {
  const functions = { total: allRecords.length, gt100: 0, gt150: 0, gt200: 0, gt300: 0 };
  const components = { total: 0, gt150: 0, gt250: 0 };
  const hooks = { total: 0, gt100: 0, gt150: 0 };
  const parameters = { ge5: 0, ge6: 0, ge7: 0, max: 0, histogram: {} };
  const nesting = { ge4: 0, ge5: 0, ge6: 0, max: 0, histogram: {} };

  const componentRecords = [];
  const hookRecords = [];

  for (const rec of allRecords) {
    if (rec.lines > 100) functions.gt100 += 1;
    if (rec.lines > 150) functions.gt150 += 1;
    if (rec.lines > 200) functions.gt200 += 1;
    if (rec.lines > 300) functions.gt300 += 1;

    if (rec.isComponent) {
      components.total += 1;
      componentRecords.push(rec);
      if (rec.lines > 150) components.gt150 += 1;
      if (rec.lines > 250) components.gt250 += 1;
    }

    if (rec.isHook) {
      hooks.total += 1;
      hookRecords.push(rec);
      if (rec.lines > 100) hooks.gt100 += 1;
      if (rec.lines > 150) hooks.gt150 += 1;
    }

    const pKey = String(rec.paramCount);
    parameters.histogram[pKey] = (parameters.histogram[pKey] ?? 0) + 1;
    if (rec.paramCount > parameters.max) parameters.max = rec.paramCount;
    if (rec.paramCount >= 5) parameters.ge5 += 1;
    if (rec.paramCount >= 6) parameters.ge6 += 1;
    if (rec.paramCount >= 7) parameters.ge7 += 1;

    const nKey = String(rec.maxNestingDepth);
    nesting.histogram[nKey] = (nesting.histogram[nKey] ?? 0) + 1;
    if (rec.maxNestingDepth > nesting.max) nesting.max = rec.maxNestingDepth;
    if (rec.maxNestingDepth >= 4) nesting.ge4 += 1;
    if (rec.maxNestingDepth >= 5) nesting.ge5 += 1;
    if (rec.maxNestingDepth >= 6) nesting.ge6 += 1;
  }

  return {
    mode: "report_only",
    hardBlocking: false,
    definitions: COMPLEXITY_DEFINITIONS,
    functions,
    components,
    hooks,
    parameters,
    nesting,
    hotspots: {
      longestFunctions: sortHotspots(allRecords, "lines"),
      longestComponents: sortHotspots(componentRecords, "lines"),
      longestHooks: sortHotspots(hookRecords, "lines"),
      mostParameters: sortHotspots(
        allRecords.filter((r) => r.paramCount >= 5),
        "paramCount",
      ),
      deepestNesting: sortHotspots(
        allRecords.filter((r) => r.maxNestingDepth >= 4),
        "maxNestingDepth",
      ),
    },
  };
}

function recordExclusion(
  exclusions,
  relPath,
  workspace,
  exclusion,
  fullPath = null,
  isDir = false,
) {
  const entry = {
    path: relPath,
    workspace,
    category: exclusion.category,
    reason: exclusion.reason,
  };
  if (isDir) {
    entry.kind = "directory";
  } else if (fullPath && TARGET_SOURCE_PATTERN.test(relPath)) {
    try {
      entry.lines = countPhysicalLines(fs.readFileSync(fullPath, "utf8"));
    } catch {
      // Do not hide production read errors; excluded file line count is purely informational.
    }
  }
  exclusions.push(entry);
}

function walkDirectory({
  rootDir,
  dirPath,
  workspace,
  files,
  exclusions,
  errors,
  allComplexityRecords,
}) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (error) {
    errors.push({
      code: "SCAN_ERROR",
      path: normalizeDisplayPath(rootDir, dirPath),
      message: `Failed to read directory: ${formatErrorMessage(error)}`,
    });
    return;
  }

  entries.sort((a, b) => compareStrings(a.name, b.name));

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    const relPath = toPosixPath(path.relative(rootDir, fullPath));

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        recordExclusion(
          exclusions,
          relPath,
          workspace,
          {
            category: "build_or_deps",
            reason: "build output, dependency, or tool cache directory",
          },
          null,
          true,
        );
        continue;
      }
      walkDirectory({
        rootDir,
        dirPath: fullPath,
        workspace,
        files,
        exclusions,
        errors,
        allComplexityRecords,
      });
      continue;
    }

    if (!entry.isFile()) continue;

    const exclusion = classifyExclusion(relPath, workspace);
    if (exclusion) {
      recordExclusion(exclusions, relPath, workspace, exclusion, fullPath, false);
      continue;
    }

    let content;
    try {
      content = fs.readFileSync(fullPath, "utf8");
    } catch (error) {
      errors.push({
        code: "READ_ERROR",
        path: relPath,
        message: `Failed to read file: ${formatErrorMessage(error)}`,
      });
      continue;
    }

    const lines = countPhysicalLines(content);
    const rule = classifyLineCount(lines);

    let complexity = {
      functionCount: 0,
      componentCount: 0,
      hookCount: 0,
      maxFunctionLines: 0,
      maxComponentLines: 0,
      maxHookLines: 0,
      maxParams: 0,
      maxNestingDepth: 0,
    };

    try {
      const analysis = analyzeAstComplexity(relPath, content, workspace);
      complexity = analysis.metrics;
      for (const parseErr of analysis.parseErrors) {
        errors.push(parseErr);
      }
      for (const rec of analysis.records) {
        allComplexityRecords.push(rec);
      }
    } catch (error) {
      errors.push({
        code: "PARSE_ERROR",
        path: relPath,
        message: `Failed to analyze AST: ${formatErrorMessage(error)}`,
      });
    }

    files.push({
      path: relPath,
      workspace,
      lines,
      tier: rule.tier,
      level: rule.level,
      ruleId: rule.ruleId,
      suggestedAction: rule.suggestedAction,
      complexity,
    });
  }
}

function scanRepoRootExtras({ rootDir, exclusions, errors }) {
  let rootEntries;
  try {
    rootEntries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (error) {
    errors.push({
      code: "SCAN_ERROR",
      path: ".",
      message: `Failed to read repository root: ${formatErrorMessage(error)}`,
    });
    return;
  }

  rootEntries.sort((a, b) => compareStrings(a.name, b.name));

  for (const entry of rootEntries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory() && entry.name === "e2e") {
      walkDirectory({
        rootDir,
        dirPath: fullPath,
        workspace: null,
        files: [],
        exclusions,
        errors,
        allComplexityRecords: [],
      });
    } else if (entry.isFile() && CONFIG_FILE_PATTERN.test(entry.name)) {
      recordExclusion(
        exclusions,
        toPosixPath(entry.name),
        null,
        {
          category: "config",
          reason: "repository root config file (*.config.{ts,tsx})",
        },
        fullPath,
        false,
      );
    }
  }
}

function determineStatusAndExit(summary, mode) {
  let status;
  if (summary.errorCount > 0) {
    status = "error";
  } else if (summary.byLevel.over_limit > 0) {
    status = "over_limit";
  } else if (summary.byLevel.warn > 0) {
    status = "warn";
  } else {
    status = "pass";
  }

  let exitCode;
  if (status === "error") {
    exitCode = EXIT_CODES.ERROR;
  } else if (mode === "report") {
    exitCode = EXIT_CODES.OK;
  } else if (status === "over_limit") {
    exitCode = EXIT_CODES.OVER_LIMIT;
  } else {
    exitCode = EXIT_CODES.OK;
  }

  return { status, exitCode };
}

/**
 * Scan workspaces under rootDir and produce a stable machine-readable report.
 */
export function scanRepository({ rootDir, workspaces = DEFAULT_WORKSPACES, mode = "check" } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const files = [];
  const exclusions = [];
  const errors = [];
  const allComplexityRecords = [];

  let rootExists = false;
  try {
    rootExists = fs.statSync(resolvedRoot).isDirectory();
  } catch (error) {
    errors.push({
      code: "SCAN_ERROR",
      path: ".",
      message: `Root directory is missing or inaccessible: ${formatErrorMessage(error)}`,
    });
  }

  if (rootExists) {
    scanRepoRootExtras({ rootDir: resolvedRoot, exclusions, errors });

    for (const workspace of workspaces) {
      const wsDir = path.join(resolvedRoot, ...workspace.split("/"));
      const srcDir = path.join(wsDir, "src");

      let wsStat;
      try {
        wsStat = fs.statSync(wsDir);
      } catch (error) {
        errors.push({
          code: "MISSING_WORKSPACE",
          path: workspace,
          message: `Workspace directory missing or inaccessible: ${formatErrorMessage(error)}`,
        });
        continue;
      }

      if (!wsStat.isDirectory()) {
        errors.push({
          code: "MISSING_WORKSPACE",
          path: workspace,
          message: "Workspace path is not a directory",
        });
        continue;
      }

      let srcStat;
      try {
        srcStat = fs.statSync(srcDir);
      } catch (error) {
        errors.push({
          code: "MISSING_SRC",
          path: `${workspace}/src`,
          message: `Workspace src directory missing or inaccessible: ${formatErrorMessage(error)}`,
        });
        continue;
      }

      if (!srcStat.isDirectory()) {
        errors.push({
          code: "MISSING_SRC",
          path: `${workspace}/src`,
          message: "Workspace src path is not a directory",
        });
        continue;
      }

      walkDirectory({
        rootDir: resolvedRoot,
        dirPath: wsDir,
        workspace,
        files,
        exclusions,
        errors,
        allComplexityRecords,
      });
    }
  }

  files.sort((a, b) => {
    if (b.lines !== a.lines) return b.lines - a.lines;
    return compareStrings(a.path, b.path);
  });
  exclusions.sort((a, b) => {
    const catCmp = compareStrings(a.category, b.category);
    if (catCmp !== 0) return catCmp;
    return compareStrings(a.path, b.path);
  });
  errors.sort((a, b) => {
    const pathCmp = compareStrings(a.path ?? "", b.path ?? "");
    if (pathCmp !== 0) return pathCmp;
    return (a.line ?? 0) - (b.line ?? 0);
  });

  const byTier = {
    normal: 0,
    warn: 0,
    block_new: 0,
    priority_remediation: 0,
  };
  const byLevel = {
    normal: 0,
    warn: 0,
    over_limit: 0,
  };
  const byWorkspace = Object.fromEntries(
    workspaces.map((ws) => [
      ws,
      {
        files: 0,
        lines: 0,
        byTier: { normal: 0, warn: 0, block_new: 0, priority_remediation: 0 },
      },
    ]),
  );

  let totalLines = 0;
  for (const file of files) {
    totalLines += file.lines;
    byTier[file.tier] += 1;
    byLevel[file.level] += 1;
    const wsStats = byWorkspace[file.workspace];
    if (wsStats) {
      wsStats.files += 1;
      wsStats.lines += file.lines;
      wsStats.byTier[file.tier] += 1;
    }
  }

  const exclusionsByCategory = emptyExclusionsByCategory();
  for (const excl of exclusions) {
    exclusionsByCategory[excl.category] = (exclusionsByCategory[excl.category] ?? 0) + 1;
  }

  const summary = {
    totalFiles: files.length,
    totalLines,
    byTier,
    byLevel,
    byWorkspace,
    exclusionsTotal: exclusions.length,
    exclusionsByCategory,
    errorCount: errors.length,
  };

  const { status, exitCode } = determineStatusAndExit(summary, mode);

  return {
    schemaVersion: SCHEMA_VERSION,
    tool: TOOL_NAME,
    generatedAt: new Date().toISOString(),
    mode,
    status,
    exitCode,
    thresholds: SIZE_THRESHOLDS,
    rules: RULES,
    workspaces: [...workspaces],
    summary,
    files,
    exclusions,
    complexity: buildComplexitySummary(allComplexityRecords),
    errors,
  };
}

export function formatTextReport(report) {
  const lines = [];
  const { summary, complexity } = report;

  lines.push(
    `[check-size] status=${report.status} mode=${report.mode} exitCode=${report.exitCode} schema=${report.schemaVersion}`,
  );
  lines.push(
    `Scanned ${summary.totalFiles} production TS/TSX files (${summary.totalLines} physical lines) across ${report.workspaces.join(", ")}.`,
  );
  lines.push(
    `Tiers: normal(<=600)=${summary.byTier.normal}, warn(601-800)=${summary.byTier.warn}, block_new(801-1000)=${summary.byTier.block_new}, priority(>1000)=${summary.byTier.priority_remediation}`,
  );

  lines.push("", "By workspace:");
  for (const ws of report.workspaces) {
    const stats = summary.byWorkspace[ws];
    lines.push(
      `  ${ws}: files=${stats.files} lines=${stats.lines} (<=600:${stats.byTier.normal}, 601-800:${stats.byTier.warn}, 801-1000:${stats.byTier.block_new}, >1000:${stats.byTier.priority_remediation})`,
    );
  }

  const flagged = report.files.filter((f) => f.tier !== "normal");
  if (flagged.length > 0) {
    lines.push("", `Flagged files (${flagged.length}):`);
    for (const file of flagged) {
      lines.push(
        `  [${file.level}] ${file.ruleId} | ${file.workspace} | ${file.lines}L | ${file.path} -> ${file.suggestedAction}`,
      );
    }
  } else if (summary.totalFiles > 0) {
    lines.push("", "Flagged files: none.");
  }

  const exclParts = EXCLUSION_CATEGORIES.map(
    (cat) => `${cat}=${summary.exclusionsByCategory[cat] ?? 0}`,
  );
  lines.push("", `Exclusions (${summary.exclusionsTotal}): ${exclParts.join(", ")}`);

  lines.push(
    "",
    "AST complexity (report-only, non-blocking):",
    `  functions: total=${complexity.functions.total}, >100=${complexity.functions.gt100}, >150=${complexity.functions.gt150}, >200=${complexity.functions.gt200}, >300=${complexity.functions.gt300}`,
    `  components: total=${complexity.components.total}, >150=${complexity.components.gt150}, >250=${complexity.components.gt250}`,
    `  hooks: total=${complexity.hooks.total}, >100=${complexity.hooks.gt100}, >150=${complexity.hooks.gt150}`,
    `  parameters: >=5=${complexity.parameters.ge5}, >=6=${complexity.parameters.ge6}, >=7=${complexity.parameters.ge7}, max=${complexity.parameters.max}`,
    `  nesting: >=4=${complexity.nesting.ge4}, >=5=${complexity.nesting.ge5}, >=6=${complexity.nesting.ge6}, max=${complexity.nesting.max}`,
  );

  if (complexity.hotspots.longestFunctions.length > 0) {
    const top = complexity.hotspots.longestFunctions[0];
    lines.push(
      `  top function: ${top.name} (${top.lines}L) at ${top.path}:${top.startLine}-${top.endLine}`,
    );
  }
  if (complexity.hotspots.longestComponents.length > 0) {
    const top = complexity.hotspots.longestComponents[0];
    lines.push(
      `  top component: ${top.name} (${top.lines}L) at ${top.path}:${top.startLine}-${top.endLine}`,
    );
  }
  if (complexity.hotspots.longestHooks.length > 0) {
    const top = complexity.hotspots.longestHooks[0];
    lines.push(
      `  top hook: ${top.name} (${top.lines}L) at ${top.path}:${top.startLine}-${top.endLine}`,
    );
  }
  if (complexity.hotspots.mostParameters.length > 0) {
    const top = complexity.hotspots.mostParameters[0];
    lines.push(
      `  top params: ${top.name} (${top.paramCount} params) at ${top.path}:${top.startLine}`,
    );
  }
  if (complexity.hotspots.deepestNesting.length > 0) {
    const top = complexity.hotspots.deepestNesting[0];
    lines.push(
      `  top nesting: ${top.name} (depth ${top.maxNestingDepth}) at ${top.path}:${top.startLine}`,
    );
  }

  if (report.errors.length > 0) {
    lines.push("", `Errors (${report.errors.length}):`);
    for (const err of report.errors) {
      const loc = err.line ? `:${err.line}${err.column ? `:${err.column}` : ""}` : "";
      lines.push(`  [${err.code}] ${err.path}${loc}: ${err.message}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function usageText() {
  return [
    "Usage: node scripts/check-size.mjs [options]",
    "",
    "Options:",
    "  --mode <check|report>       check (default): exit 1 on >800L; report: exit 0 on inventory (exit 2 on errors)",
    "  --format <text|json>        Output format (default: text)",
    "  --root <dir>                Repository root to scan (default: repo root)",
    "  --workspaces <a,b,...>      Comma-separated workspace paths relative to root",
    "  --help                      Show this help message",
    "",
    "Exit codes:",
    "  0  pass or warn-only (check mode), or clean inventory scan (report mode)",
    "  1  over-limit file (>800 physical lines) detected in check mode",
    "  2  CLI, scan, read, or TypeScript parse error (never reported as pass)",
    "",
  ].join("\n");
}

function parseCliArgs(argv) {
  const args = {
    mode: "check",
    format: "text",
    rootDir: null,
    workspaces: DEFAULT_WORKSPACES,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") continue;
    if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--mode") {
      const value = argv[++i];
      if (value !== "check" && value !== "report") {
        throw new Error(`Invalid --mode value: ${String(value)} (expected "check" or "report")`);
      }
      args.mode = value;
    } else if (token === "--format") {
      const value = argv[++i];
      if (value !== "text" && value !== "json") {
        throw new Error(`Invalid --format value: ${String(value)} (expected "text" or "json")`);
      }
      args.format = value;
    } else if (token === "--root") {
      const value = argv[++i];
      if (!value) throw new Error("Missing value for --root");
      args.rootDir = value;
    } else if (token === "--workspaces") {
      const value = argv[++i];
      if (!value) throw new Error("Missing value for --workspaces");
      const list = value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (list.length === 0) throw new Error("--workspaces must contain at least one workspace");
      args.workspaces = list;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return args;
}

function makeCliErrorReport(message, mode, workspaces) {
  return {
    schemaVersion: SCHEMA_VERSION,
    tool: TOOL_NAME,
    generatedAt: new Date().toISOString(),
    mode,
    status: "error",
    exitCode: EXIT_CODES.ERROR,
    thresholds: SIZE_THRESHOLDS,
    rules: RULES,
    workspaces: [...workspaces],
    summary: {
      totalFiles: 0,
      totalLines: 0,
      byTier: { normal: 0, warn: 0, block_new: 0, priority_remediation: 0 },
      byLevel: { normal: 0, warn: 0, over_limit: 0 },
      byWorkspace: {},
      exclusionsTotal: 0,
      exclusionsByCategory: emptyExclusionsByCategory(),
      errorCount: 1,
    },
    files: [],
    exclusions: [],
    complexity: buildComplexitySummary([]),
    errors: [{ code: "CLI_ERROR", path: "(cli)", message }],
  };
}

export function runCli(argv = process.argv.slice(2)) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const wantsJson = argv.includes("json") && argv.includes("--format");

  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    const message = formatErrorMessage(error);
    if (wantsJson) {
      const report = makeCliErrorReport(message, "check", DEFAULT_WORKSPACES);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stderr.write(`[check-size] ERROR: ${message}\n${usageText()}`);
    }
    return EXIT_CODES.ERROR;
  }

  if (args.help) {
    process.stdout.write(usageText());
    return EXIT_CODES.OK;
  }

  const report = scanRepository({
    rootDir: args.rootDir ?? defaultRoot,
    workspaces: args.workspaces,
    mode: args.mode,
  });

  if (args.format === "json") {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const output = formatTextReport(report);
    if (report.exitCode === EXIT_CODES.OK) {
      process.stdout.write(output);
    } else {
      process.stderr.write(output);
    }
  }

  return report.exitCode;
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    process.stderr.write(`[check-size] FATAL: ${formatErrorMessage(error)}\n`);
    process.exitCode = EXIT_CODES.ERROR;
  }
}
