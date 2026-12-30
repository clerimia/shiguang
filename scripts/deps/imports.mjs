import ts from "typescript";

function bindingKind(clause, verbatim) {
  if (clause?.isTypeOnly) return "type";
  const names = (clause?.namedBindings ?? clause?.exportClause)?.elements ?? [];
  const types = names.filter((item) => item.isTypeOnly).length;
  if (!types) return "runtime";
  // verbatim 下即使全是行内 type，仍会留下 import {} 或 export {} 的加载副作用。
  return verbatim || clause.name || types < names.length ? "mixed" : "type";
}

function literal(node) {
  if (!node) return undefined;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
    return literal(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literal(node.left);
    const right = literal(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const value = literal(span.expression);
      if (value === undefined) return undefined;
      text += value + span.literal.text;
    }
    return text;
  }
}

export function readImports(source, text, options) {
  const file = ts.createSourceFile(source, text, ts.ScriptTarget.Latest);
  const imports = [];
  const errors = [];
  const location = (pos) => {
    const { line, character } = file.getLineAndCharacterOfPosition(pos);
    return { source, line: line + 1, column: character + 1 };
  };
  for (const diagnostic of file.parseDiagnostics) {
    errors.push({
      ...location(diagnostic.start ?? 0),
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    });
  }
  function add(node, target, kind, syntax) {
    imports.push({
      ...location(node.getStart(file)),
      specifier: literal(target),
      kind: file.isDeclarationFile ? "type" : kind,
      syntax,
    });
  }
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      add(
        node,
        node.moduleSpecifier,
        bindingKind(clause, options.verbatimModuleSyntax),
        clause ? "import" : "side-effect",
      );
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      add(node, node.moduleSpecifier, bindingKind(node, options.verbatimModuleSyntax), "export");
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      add(
        node,
        node.moduleReference.expression,
        node.isTypeOnly ? "type" : "runtime",
        "import-equals",
      );
    } else if (ts.isImportTypeNode(node)) {
      add(node, node.argument.literal, "type", "import-type");
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node, node.arguments[0], "runtime", "dynamic");
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return { imports, errors };
}
