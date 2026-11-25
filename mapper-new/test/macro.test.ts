import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { transformMacro } from "../src/macro.ts";
import { SpanMapKind } from "../src/protocol.ts";

test("inlines simple expression macro blocks", () => {
  const source = "const sum = @{ 1 + 2 };";
  const result = transformMacro(source, "utf-16");

  assert.equal(result.extension, ".ts");
  assert.equal(result.text, "const sum = 3;");
  assert.equal(result.diagnostics, undefined);
  assert.deepEqual(result.mappings, [
    [0, 12, 0, 12, SpanMapKind.Verbatim],
    [12, 1, 12, 10, SpanMapKind.Atom],
    [13, 1, 22, 1, SpanMapKind.Verbatim],
  ]);
});

test("supports object literals, arrays, strings, bigints, and special numbers", () => {
  const source = [
    "const obj = @{ { a: 1, b: 'hi', 'k-2': true } };",
    "const arr = @{ [1, 2, 3].map(n => n * 10) };",
    "const big = @{ 42n };",
    "const special = @{ [NaN, Infinity, -Infinity, -0, null, undefined] };",
  ].join("\n");

  const result = transformMacro(source, "utf-16");

  assert.equal(result.diagnostics, undefined);
  assert.equal(
    result.text,
    [
      'const obj = { a: 1, b: "hi", "k-2": true };',
      "const arr = [10, 20, 30];",
      "const big = 42n;",
      "const special = [NaN, Infinity, -Infinity, -0, null, undefined];",
    ].join("\n"),
  );
});

test("supports multi-statement blocks with return", () => {
  const source = [
    "const primes = @{",
    "  const out = [];",
    "  for (let n = 2; out.length < 5; n++) {",
    "    let prime = true;",
    "    for (let d = 2; d * d <= n; d++) {",
    "      if (n % d === 0) { prime = false; break; }",
    "    }",
    "    if (prime) out.push(n);",
    "  }",
    "  return out;",
    "};",
  ].join("\n");

  const result = transformMacro(source, "utf-16");

  assert.equal(result.diagnostics, undefined);
  assert.equal(result.text, "const primes = [2, 3, 5, 7, 11];");
});

test("persists compile-time definitions across blocks in the same file", () => {
  const source = [
    "@{",
    "  const ROUTES = ['home', 'about', 'contact'];",
    "  function toLabel(name) {",
    "    return name[0].toUpperCase() + name.slice(1);",
    "  }",
    "}",
    "type Route = @{ raw(ROUTES.map(r => JSON.stringify(r)).join(' | ')) };",
    "const labels = @{ Object.fromEntries(ROUTES.map(r => [r, toLabel(r)])) };",
  ].join("\n");

  const result = transformMacro(source, "utf-16");

  assert.equal(result.diagnostics, undefined);
  assert.equal(
    result.text,
    [
      "",
      'type Route = "home" | "about" | "contact";',
      'const labels = { home: "Home", about: "About", contact: "Contact" };',
    ].join("\n"),
  );
});

test("supports raw(), ident(), and quote() helpers for TypeScript codegen", () => {
  const source = [
    "@{",
    "  const fields = [['id', 'number'], ['name', 'string']];",
    "}",
    "interface @{ ident('User' + 'Record') } {",
    "  @{ raw(fields.map(([k, t]) => `readonly ${k}: ${t};`).join(' ')) }",
    "}",
    "const tag = @{ raw(quote('v1')) };",
  ].join("\n");

  const result = transformMacro(source, "utf-16");

  assert.equal(result.diagnostics, undefined);
  assert.equal(
    result.text,
    [
      "",
      "interface UserRecord {",
      "  readonly id: number; readonly name: string;",
      "}",
      'const tag = "v1";',
    ].join("\n"),
  );
});

test("ignores @{ ... } inside strings, comments, and regexes, but expands inside template interpolations", () => {
  const source = [
    "// @{ throw new Error('comment'); }",
    "/* @{ throw new Error('block comment'); } */",
    'const s1 = "@{ 1 + 2 }";',
    "const s2 = '@{ 1 + 2 }';",
    "const re = /@{ 1 + 2 }/;",
    "const tpl = `literal @{ 1 + 2 } vs expr ${@{ 1 + 2 }}`;",
  ].join("\n");

  const result = transformMacro(source, "utf-16");

  assert.equal(result.diagnostics, undefined);
  assert.equal(
    result.text,
    [
      "// @{ throw new Error('comment'); }",
      "/* @{ throw new Error('block comment'); } */",
      'const s1 = "@{ 1 + 2 }";',
      "const s2 = '@{ 1 + 2 }';",
      "const re = /@{ 1 + 2 }/;",
      "const tpl = `literal @{ 1 + 2 } vs expr ${3}`;",
    ].join("\n"),
  );
});

test("leaves TypeScript decorators intact", () => {
  const source = [
    "function sealed(ctor: Function) {}",
    "@sealed",
    "class Example {",
    "  value = @{ 6 * 7 };",
    "}",
  ].join("\n");

  const result = transformMacro(source, "utf-16");

  assert.equal(result.diagnostics, undefined);
  assert.equal(
    result.text,
    [
      "function sealed(ctor: Function) {}",
      "@sealed",
      "class Example {",
      "  value = 42;",
      "}",
    ].join("\n"),
  );
});

test("reads external files via readText and readJson relative to the source file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tscm-macro-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(
    join(dir, "schema.json"),
    JSON.stringify({ version: 2, roles: ["admin", "member"] }),
    "utf8",
  );

  const source = [
    "@{ const schema = readJson('./schema.json'); }",
    "export const VERSION = @{ schema.version };",
    "export type Role = @{ raw(schema.roles.map(r => quote(r)).join(' | ')) };",
  ].join("\n");

  const result = transformMacro(source, "utf-16", {
    fileName: join(dir, "model.tscm"),
  });

  assert.equal(result.diagnostics, undefined);
  assert.equal(
    result.text,
    [
      "",
      "export const VERSION = 2;",
      'export type Role = "admin" | "member";',
    ].join("\n"),
  );
});

test("reports diagnostics for unterminated, syntax-error, and runtime-error macros", () => {
  const unterminated = transformMacro("const a = @{ 1 + 2;", "utf-16");
  assert.equal(unterminated.diagnostics?.length, 1);
  assert.equal(unterminated.diagnostics?.[0].start, 10);
  assert.equal(unterminated.diagnostics?.[0].length, 2);

  const runtimeErr = transformMacro(
    'const a = @{ throw new Error("boom"); };',
    "utf-16",
  );
  assert.equal(runtimeErr.diagnostics?.length, 1);
  assert.match(runtimeErr.diagnostics?.[0].messageText ?? "", /boom/);
  assert.equal(runtimeErr.text, "const a = undefined;");

  const syntaxErr = transformMacro("const a = @{ 1 + * 2 };", "utf-16");
  assert.equal(syntaxErr.diagnostics?.length, 1);
  assert.match(syntaxErr.diagnostics?.[0].messageText ?? "", /syntax error/i);
  assert.equal(syntaxErr.text, "const a = undefined;");
});

test("computes UTF-8 byte offsets accurately with multi-byte characters", () => {
  const source = 'const emoji = "😀"; const x = @{ 10 + 20 };';
  const result = transformMacro(source, "utf-8");

  assert.equal(result.text, 'const emoji = "😀"; const x = 30;');
  const macroStartUtf16 = source.indexOf("@{");
  const macroEndUtf16 = source.indexOf("};") + 1;
  const macroStartUtf8 = Buffer.byteLength(source.slice(0, macroStartUtf16));
  const macroLenUtf8 = Buffer.byteLength(source.slice(macroStartUtf16, macroEndUtf16));

  assert.deepEqual(result.mappings, [
    [0, macroStartUtf8, 0, macroStartUtf8, SpanMapKind.Verbatim],
    [macroStartUtf8, 2, macroStartUtf8, macroLenUtf8, SpanMapKind.Atom],
    [macroStartUtf8 + 2, 1, macroStartUtf8 + macroLenUtf8, 1, SpanMapKind.Verbatim],
  ]);
});
