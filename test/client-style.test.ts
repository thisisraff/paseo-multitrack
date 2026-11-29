import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Decision 62 keeps the client on one type scale, a 4-point spacing grid and host icons. Nothing
// stops an inline `fontSize: 13.5` or a "▸" from creeping back in, so this scans the views.

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const FONT_SIZES = new Set([11, 12, 13, 14, 16, 20]);
const FONT_WEIGHTS = new Set(["400", "500", "600"]);
// 1 is a hairline (a separator's margin), not spacing.
const SPACING = new Set([0, 1, 4, 8, 12, 16, 20, 24, 32]);
const SPACING_PROP = /^(padding|margin)(Horizontal|Vertical|Top|Bottom|Left|Right|Start|End)?$|^(gap|rowGap|columnGap)$/;
const GLYPHS = /[●◐○◉◌▸▶▾▼☐☑✓✕⋯⚠]|📎|🔗|🎞/u;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "vendor" ? [] : sources(file);
    return /\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

/** The numbers a style value can come out as: the literal itself, or either side of a `?:`, `??` or `||`. */
function literals(node: ts.Expression): (ts.NumericLiteral | ts.StringLiteral)[] {
  if (ts.isNumericLiteral(node) || ts.isStringLiteral(node)) return [node];
  if (ts.isParenthesizedExpression(node)) return literals(node.expression);
  if (ts.isConditionalExpression(node)) return [...literals(node.whenTrue), ...literals(node.whenFalse)];
  if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    return [...literals(node.left), ...literals(node.right)];
  }
  return [];
}

function violations(): string[] {
  const files = [path.join(root, "index.client.tsx"), ...sources(path.join(root, "client"))];
  const found: string[] = [];
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const where = (node: ts.Node) => `${path.relative(root, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
        const name = node.name.text;
        const allowed: Set<number | string> | null = name === "fontSize" ? FONT_SIZES : name === "fontWeight" ? FONT_WEIGHTS : SPACING_PROP.test(name) ? SPACING : null;
        for (const literal of allowed ? literals(node.initializer) : []) {
          const value = ts.isNumericLiteral(literal) ? Number(literal.text) : literal.text;
          if (!allowed!.has(value)) found.push(`${where(literal)} ${name}: ${literal.text}`);
        }
      }
      if ((ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && GLYPHS.test(node.text)) {
        found.push(`${where(node)} glyph in ${JSON.stringify(node.text.trim().slice(0, 40))}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

test("client views use the type scale, the spacing grid and host icons", () => {
  assert.deepEqual(violations(), []);
});
