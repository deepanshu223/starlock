import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
const foundation = ["contracts", "errors", "config", "runtime"];
const core = [...foundation, "backends", "auth", "lifecycle", "catalog", "shaping", "archive", "calls"];
const imports: Record<string, string[]> = {
    contracts: [], errors: ["contracts"], config: ["contracts", "errors"], runtime: foundation.slice(0, 3),
    backends: foundation, auth: foundation, lifecycle: [...foundation, "backends", "auth"], catalog: foundation,
    shaping: foundation, archive: [...foundation, "shaping"], calls: [...foundation, "lifecycle", "catalog", "shaping", "archive"],
    ops: core, doors: [...foundation, "ops"], "main.ts": [...core, "ops", "doors"]
};
function violations(file: string, src: string) {
    const tree = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    const mod = file.replaceAll("\\", "/").split("/")[1]!;
    const out: string[] = [];
    for (const n of tree.statements) {
        if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
            const m = n.moduleSpecifier;
            if (!m || !ts.isStringLiteral(m))
                continue;
            const name = m.text;
            const target = name.startsWith(".") ? posix.normalize(posix.join(posix.dirname(file), name)).split("/")[1] : undefined;
            if (target && target !== mod && !imports[mod]?.includes(target))
                out.push(name);
            if (name.startsWith("@modelcontextprotocol/sdk/client/") && mod !== "backends" ||
                name.startsWith("@modelcontextprotocol/sdk/server/") && !file.startsWith("src/doors/mcp/") ||
                name === "node:sqlite" && !["archive", "auth"].includes(mod) ||
                name === "node:child_process" && !["backends", "runtime"].includes(mod))
                out.push(name);
        }
        if (!ts.isVariableStatement(n) || mod === "main.ts")
            continue;
        const before = src.slice(n.getFullStart(), n.getStart());
        if (/\/\/ module state allowed: \S/.test(before)) {
            console.info(file + ": " + before.trim());
            continue;
        }
        for (const d of n.declarationList.declarations) {
            const v = d.initializer, id = d.name.getText(tree);
            if (!(n.declarationList.flags & ts.NodeFlags.Const) ||
                (v && ts.isNewExpression(v) && ["Set", "Map", "WeakMap", "WeakSet"].includes(v.expression.getText(tree))) ||
                (v && ts.isArrayLiteralExpression(v) && !v.elements.length))
                out.push(id);
            if (v && ts.isObjectLiteralExpression(v) && ts.isIdentifier(d.name)) {
                function visit(x: ts.Node) {
                    if (ts.isBinaryExpression(x) && x.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && x.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
                        (ts.isElementAccessExpression(x.left) || ts.isPropertyAccessExpression(x.left)) && x.left.expression.getText(tree) === id)
                        out.push(id);
                    ts.forEachChild(x, visit);
                }
                visit(tree);
            }
        }
    }
    return out;
}
test("source respects module ownership", () => {
    for (const f of globSync("src/**/*.ts"))
        assert.deepEqual(violations(f.replaceAll("\\", "/"), readFileSync(f, "utf8")), [], f);
});
test("layer and SDK ownership violations are reported", () => {
    assert.deepEqual(violations("src/catalog/index.ts", "import '../calls/index.ts'; import '@modelcontextprotocol/sdk/client/index.js'; import 'node:sqlite';"), ["../calls/index.ts", "@modelcontextprotocol/sdk/client/index.js", "node:sqlite"]);
});
test("mutable module state requires a documented exception", () => {
    assert.deepEqual(violations("src/archive/test.ts", "let x; const y = new Map(); export let z;\n// module state allowed: fixture counter\nlet allowed;"), ["x", "y", "z"]);
});
