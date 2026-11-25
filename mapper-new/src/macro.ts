import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

import {
  SpanMapKind,
  type MapperDiagnostic,
  type PositionEncoding,
  type SpanMapping,
  type TransformResult,
} from "./protocol.ts";
import { encodeUtf8TransformResult } from "./utf8.ts";

export interface TransformMacroOptions {
  fileName?: string;
  options?: Record<string, unknown>;
  compilerOptions?: Record<string, unknown>;
}

interface MacroBlockSpan {
  start: number;
  end: number;
  code: string;
}

interface EvalOutcome {
  hasValue: boolean;
  value: unknown;
}

const RAW_CODE = Symbol.for("tscm.rawCode");

interface RawCode {
  [RAW_CODE]: string;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "as",
  "await",
  "case",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "extends",
  "implements",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "satisfies",
  "throw",
  "typeof",
  "void",
  "yield",
]);

const STATEMENT_START_PATTERN =
  /^(?:(?:async\s+)?function[\s*(]|class\b|(?:const|let|var|if|for|while|do|switch|try|throw|return|debugger)\b)/;

const IDENTIFIER_PATTERN = /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u;

const DIAGNOSTIC_UNTERMINATED_MACRO = 1001;
const DIAGNOSTIC_MACRO_SYNTAX_ERROR = 1002;
const DIAGNOSTIC_MACRO_RUNTIME_ERROR = 1003;
const DIAGNOSTIC_MACRO_SERIALIZE_ERROR = 1004;

/**
 * Transforms a `.tscm` source file by scanning for `@{ ... }` compile-time
 * macro blocks, executing them sequentially in a per-file VM context, and
 * inlining their results into the mapped TypeScript output.
 */
export function transformMacro(
  content: string,
  positionEncoding: PositionEncoding,
  transformOptions: TransformMacroOptions = {},
): TransformResult {
  const { blocks, diagnostics } = scanMacroBlocks(content);
  const fileName = transformOptions.fileName ?? "";

  if (blocks.length === 0) {
    const result: TransformResult = {
      text: content,
      extension: ".ts",
      mappings: content.length > 0
        ? [[0, content.length, 0, content.length, SpanMapKind.Verbatim]]
        : [],
    };
    if (diagnostics.length > 0) {
      result.diagnostics = diagnostics;
    }
    return positionEncoding === "utf-8"
      ? encodeUtf8TransformResult(result, content)
      : result;
  }

  const context = createMacroContext(fileName, transformOptions);
  const parts: string[] = [];
  const mappings: SpanMapping[] = [];
  let cursor = 0;
  let virtualCursor = 0;

  for (const block of blocks) {
    if (block.start > cursor) {
      const verbatim = content.slice(cursor, block.start);
      parts.push(verbatim);
      mappings.push([
        virtualCursor,
        verbatim.length,
        cursor,
        verbatim.length,
        SpanMapKind.Verbatim,
      ]);
      virtualCursor += verbatim.length;
    }

    let emitted = "";
    try {
      const outcome = evaluateMacroBlock(block.code, context, fileName);
      if (outcome.hasValue) {
        emitted = serializeMacroValue(outcome.value);
      }
    } catch (error) {
      const { code, message } = classifyMacroError(error);
      diagnostics.push({
        code,
        messageText: message,
        start: block.start,
        length: block.end - block.start,
      });
      emitted = "undefined";
    }

    if (emitted.length > 0) {
      parts.push(emitted);
      mappings.push([
        virtualCursor,
        emitted.length,
        block.start,
        block.end - block.start,
        SpanMapKind.Atom,
      ]);
      virtualCursor += emitted.length;
    }

    cursor = block.end;
  }

  if (cursor < content.length) {
    const tail = content.slice(cursor);
    parts.push(tail);
    mappings.push([
      virtualCursor,
      tail.length,
      cursor,
      tail.length,
      SpanMapKind.Verbatim,
    ]);
  }

  const result: TransformResult = {
    text: parts.join(""),
    extension: ".ts",
    mappings,
  };
  if (diagnostics.length > 0) {
    result.diagnostics = diagnostics;
  }

  return positionEncoding === "utf-8"
    ? encodeUtf8TransformResult(result, content)
    : result;
}

/**
 * Finds all `@{ ... }` macro blocks outside of strings, comments, and regex
 * literals. Scans inside template literal `${ ... }` interpolations so macros
 * can be embedded inside template strings as well.
 */
function scanMacroBlocks(content: string): {
  blocks: MacroBlockSpan[];
  diagnostics: MapperDiagnostic[];
} {
  const blocks: MacroBlockSpan[] = [];
  const diagnostics: MapperDiagnostic[] = [];
  const templateBraceDepths: number[] = [];
  let canStartRegex = true;
  let i = 0;

  while (i < content.length) {
    const ch = content.charCodeAt(i);

    if (isWhitespace(ch)) {
      i++;
      continue;
    }

    // Line comment
    if (ch === 0x2f /* / */ && content.charCodeAt(i + 1) === 0x2f /* / */) {
      i = skipLineComment(content, i + 2);
      continue;
    }

    // Block comment
    if (ch === 0x2f /* / */ && content.charCodeAt(i + 1) === 0x2a /* * */) {
      i = skipBlockComment(content, i + 2);
      continue;
    }

    // Single or double quoted string
    if (ch === 0x27 /* ' */ || ch === 0x22 /* " */) {
      i = skipQuotedString(content, i + 1, ch);
      canStartRegex = false;
      continue;
    }

    // Template literal
    if (ch === 0x60 /* ` */) {
      const next = scanTemplateLiteral(content, i + 1);
      if (next.interpolated) {
        templateBraceDepths.push(0);
        canStartRegex = true;
      } else {
        canStartRegex = false;
      }
      i = next.index;
      continue;
    }

    // Macro block start: @{
    if (ch === 0x40 /* @ */ && content.charCodeAt(i + 1) === 0x7b /* { */) {
      const end = scanBalancedBlock(content, i + 2);
      if (end === -1) {
        diagnostics.push({
          code: DIAGNOSTIC_UNTERMINATED_MACRO,
          messageText: "Unterminated macro block '@{'.",
          start: i,
          length: 2,
        });
        break;
      }
      blocks.push({
        start: i,
        end,
        code: content.slice(i + 2, end - 1),
      });
      i = end;
      canStartRegex = false;
      continue;
    }

    // Regex literal vs division
    if (ch === 0x2f /* / */) {
      if (canStartRegex) {
        i = skipRegexLiteral(content, i + 1);
        canStartRegex = false;
      } else {
        i++;
        canStartRegex = true;
      }
      continue;
    }

    // Track braces for template literal `${ ... }` exits
    if (ch === 0x7b /* { */) {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1]++;
      }
      i++;
      canStartRegex = true;
      continue;
    }

    if (ch === 0x7d /* } */) {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths.length - 1;
        if (templateBraceDepths[top] === 0) {
          templateBraceDepths.pop();
          const next = scanTemplateLiteral(content, i + 1);
          if (next.interpolated) {
            templateBraceDepths.push(0);
            canStartRegex = true;
          } else {
            canStartRegex = false;
          }
          i = next.index;
          continue;
        }
        templateBraceDepths[top]--;
      }
      i++;
      canStartRegex = true;
      continue;
    }

    if (ch === 0x29 /* ) */ || ch === 0x5d /* ] */) {
      i++;
      canStartRegex = false;
      continue;
    }

    if (
      (ch === 0x2b /* + */ && content.charCodeAt(i + 1) === 0x2b) ||
      (ch === 0x2d /* - */ && content.charCodeAt(i + 1) === 0x2d)
    ) {
      i += 2;
      canStartRegex = false;
      continue;
    }

    if (isAsciiDigit(ch)) {
      i = skipNumericLiteral(content, i);
      canStartRegex = false;
      continue;
    }

    if (isIdentifierStart(ch)) {
      const end = skipIdentifier(content, i);
      const word = content.slice(i, end);
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
      i = end;
      continue;
    }

    i++;
    canStartRegex = true;
  }

  return { blocks, diagnostics };
}

/**
 * Scans from just after `@{` until its matching `}`, respecting strings,
 * template literals (including `${...}`), comments, and regex literals.
 */
function scanBalancedBlock(content: string, start: number): number {
  let depth = 1;
  const templateBraceDepths: number[] = [];
  let canStartRegex = true;
  let i = start;

  while (i < content.length) {
    const ch = content.charCodeAt(i);

    if (isWhitespace(ch)) {
      i++;
      continue;
    }

    if (ch === 0x2f && content.charCodeAt(i + 1) === 0x2f) {
      i = skipLineComment(content, i + 2);
      continue;
    }

    if (ch === 0x2f && content.charCodeAt(i + 1) === 0x2a) {
      i = skipBlockComment(content, i + 2);
      continue;
    }

    if (ch === 0x27 || ch === 0x22) {
      i = skipQuotedString(content, i + 1, ch);
      canStartRegex = false;
      continue;
    }

    if (ch === 0x60) {
      const next = scanTemplateLiteral(content, i + 1);
      if (next.interpolated) {
        templateBraceDepths.push(0);
        canStartRegex = true;
      } else {
        canStartRegex = false;
      }
      i = next.index;
      continue;
    }

    if (ch === 0x2f) {
      if (canStartRegex) {
        i = skipRegexLiteral(content, i + 1);
        canStartRegex = false;
      } else {
        i++;
        canStartRegex = true;
      }
      continue;
    }

    if (ch === 0x7b /* { */) {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1]++;
      } else {
        depth++;
      }
      i++;
      canStartRegex = true;
      continue;
    }

    if (ch === 0x7d /* } */) {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths.length - 1;
        if (templateBraceDepths[top] === 0) {
          templateBraceDepths.pop();
          const next = scanTemplateLiteral(content, i + 1);
          if (next.interpolated) {
            templateBraceDepths.push(0);
            canStartRegex = true;
          } else {
            canStartRegex = false;
          }
          i = next.index;
          continue;
        }
        templateBraceDepths[top]--;
        i++;
        canStartRegex = true;
        continue;
      }

      depth--;
      i++;
      if (depth === 0) {
        return i;
      }
      canStartRegex = true;
      continue;
    }

    if (ch === 0x29 || ch === 0x5d) {
      i++;
      canStartRegex = false;
      continue;
    }

    if (
      (ch === 0x2b && content.charCodeAt(i + 1) === 0x2b) ||
      (ch === 0x2d && content.charCodeAt(i + 1) === 0x2d)
    ) {
      i += 2;
      canStartRegex = false;
      continue;
    }

    if (isAsciiDigit(ch)) {
      i = skipNumericLiteral(content, i);
      canStartRegex = false;
      continue;
    }

    if (isIdentifierStart(ch)) {
      const end = skipIdentifier(content, i);
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(content.slice(i, end));
      i = end;
      continue;
    }

    i++;
    canStartRegex = true;
  }

  return -1;
}

function skipLineComment(content: string, start: number): number {
  let i = start;
  while (i < content.length) {
    const ch = content.charCodeAt(i);
    if (ch === 0x0a /* \n */ || ch === 0x0d /* \r */) {
      return i + 1;
    }
    i++;
  }
  return i;
}

function skipBlockComment(content: string, start: number): number {
  const close = content.indexOf("*/", start);
  return close === -1 ? content.length : close + 2;
}

function skipQuotedString(content: string, start: number, quote: number): number {
  let i = start;
  while (i < content.length) {
    const ch = content.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    if (ch === 0x0a || ch === 0x0d) {
      return i + 1;
    }
    i++;
  }
  return i;
}

function scanTemplateLiteral(
  content: string,
  start: number,
): { index: number; interpolated: boolean } {
  let i = start;
  while (i < content.length) {
    const ch = content.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 0x60 /* ` */) {
      return { index: i + 1, interpolated: false };
    }
    if (ch === 0x24 /* $ */ && content.charCodeAt(i + 1) === 0x7b /* { */) {
      return { index: i + 2, interpolated: true };
    }
    i++;
  }
  return { index: i, interpolated: false };
}

function skipRegexLiteral(content: string, start: number): number {
  let i = start;
  let inClass = false;
  while (i < content.length) {
    const ch = content.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 0x0a || ch === 0x0d) {
      return i;
    }
    if (ch === 0x5b /* [ */) {
      inClass = true;
      i++;
      continue;
    }
    if (ch === 0x5d /* ] */) {
      inClass = false;
      i++;
      continue;
    }
    if (ch === 0x2f /* / */ && !inClass) {
      i++;
      while (i < content.length && isAsciiAlpha(content.charCodeAt(i))) {
        i++;
      }
      return i;
    }
    i++;
  }
  return i;
}

function skipNumericLiteral(content: string, start: number): number {
  let i = start;
  while (i < content.length) {
    const ch = content.charCodeAt(i);
    if (
      isAsciiAlphaNumeric(ch) ||
      ch === 0x5f /* _ */ ||
      ch === 0x2e /* . */
    ) {
      i++;
      continue;
    }
    if (
      (ch === 0x2b || ch === 0x2d) &&
      (content.charCodeAt(i - 1) === 0x65 /* e */ ||
        content.charCodeAt(i - 1) === 0x45 /* E */)
    ) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

function skipIdentifier(content: string, start: number): number {
  let i = start + 1;
  while (i < content.length) {
    const ch = content.charCodeAt(i);
    if (isIdentifierPart(ch)) {
      i++;
    } else {
      break;
    }
  }
  return i;
}

function isWhitespace(ch: number): boolean {
  return (
    ch === 0x20 ||
    ch === 0x09 ||
    ch === 0x0a ||
    ch === 0x0d ||
    ch === 0x0b ||
    ch === 0x0c
  );
}

function isAsciiDigit(ch: number): boolean {
  return ch >= 0x30 && ch <= 0x39;
}

function isAsciiAlpha(ch: number): boolean {
  return (ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a);
}

function isAsciiAlphaNumeric(ch: number): boolean {
  return isAsciiDigit(ch) || isAsciiAlpha(ch);
}

function isIdentifierStart(ch: number): boolean {
  return isAsciiAlpha(ch) || ch === 0x24 /* $ */ || ch === 0x5f /* _ */ || ch >= 0x80;
}

function isIdentifierPart(ch: number): boolean {
  return isIdentifierStart(ch) || isAsciiDigit(ch);
}

function createMacroContext(
  fileName: string,
  transformOptions: TransformMacroOptions,
): vm.Context {
  const baseDir = fileName.length > 0 ? dirname(fileName) : process.cwd();

  const raw = (code: unknown): RawCode => {
    if (typeof code !== "string") {
      throw new TypeError(`raw() expects a string, got ${typeof code}`);
    }
    return { [RAW_CODE]: code };
  };

  const ident = (name: unknown): RawCode => {
    if (typeof name !== "string" || !IDENTIFIER_PATTERN.test(name)) {
      throw new TypeError(
        `ident() expects a valid identifier string, got ${JSON.stringify(name)}`,
      );
    }
    return { [RAW_CODE]: name };
  };

  const quote = (value: unknown): string => serializeMacroValue(value);

  const readText = (relativePath: unknown): string => {
    if (typeof relativePath !== "string") {
      throw new TypeError("readText() expects a string path");
    }
    return readFileSync(resolve(baseDir, relativePath), "utf8");
  };

  const readJson = (relativePath: unknown): unknown => {
    return JSON.parse(readText(relativePath));
  };

  // Redirect console to stderr so macro logs never corrupt stdout JSON-RPC.
  const macroConsole = {
    log: (...args: unknown[]) => console.error(...args),
    info: (...args: unknown[]) => console.error(...args),
    warn: (...args: unknown[]) => console.error(...args),
    error: (...args: unknown[]) => console.error(...args),
    debug: (...args: unknown[]) => console.error(...args),
  };

  const contextObject: Record<string, unknown> = {
    raw,
    ident,
    quote,
    readText,
    readJson,
    console: macroConsole,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    structuredClone,
    meta: {
      fileName,
      dirName: baseDir,
      options: transformOptions.options ?? {},
      compilerOptions: transformOptions.compilerOptions ?? {},
    },
  };
  contextObject.define = (name: unknown, value: unknown): void => {
    if (typeof name !== "string" || !IDENTIFIER_PATTERN.test(name)) {
      throw new TypeError(`define() expects a valid identifier name`);
    }
    contextObject[name] = value;
  };

  return vm.createContext(contextObject);
}

function evaluateMacroBlock(
  code: string,
  context: vm.Context,
  fileName: string,
): EvalOutcome {
  const leadingTrimmed = stripLeadingTrivia(code);
  if (leadingTrimmed.length === 0) {
    return { hasValue: false, value: undefined };
  }

  const scriptFilename = fileName.length > 0 ? `${fileName}#macro` : "macro.js";

  if (!STATEMENT_START_PATTERN.test(leadingTrimmed)) {
    const exprCandidate = stripTrailingSemicolon(code);
    const exprScript = tryCompileScript(
      `(\n${exprCandidate}\n)`,
      scriptFilename,
    );
    if (exprScript !== undefined) {
      return {
        hasValue: true,
        value: exprScript.runInContext(context),
      };
    }
  }

  // Statement/declaration block without top-level `return`: run in file context
  // so `const`, `let`, `var`, `function`, and `class` persist across blocks.
  const stmtScript = tryCompileScript(`${code}\n;undefined;`, scriptFilename);
  if (stmtScript !== undefined) {
    stmtScript.runInContext(context);
    return { hasValue: false, value: undefined };
  }

  // Statement block with top-level `return`: run inside an IIFE and inline the
  // returned value (unless `undefined`).
  const iifeScript = new vm.Script(
    `(function() {\n${code}\n})()`,
    { filename: scriptFilename },
  );
  const value: unknown = iifeScript.runInContext(context);
  return value === undefined
    ? { hasValue: false, value: undefined }
    : { hasValue: true, value };
}

function tryCompileScript(
  source: string,
  filename: string,
): vm.Script | undefined {
  try {
    return new vm.Script(source, { filename });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

function stripLeadingTrivia(code: string): string {
  let i = 0;
  while (i < code.length) {
    const ch = code.charCodeAt(i);
    if (isWhitespace(ch)) {
      i++;
      continue;
    }
    if (ch === 0x2f && code.charCodeAt(i + 1) === 0x2f) {
      i = skipLineComment(code, i + 2);
      continue;
    }
    if (ch === 0x2f && code.charCodeAt(i + 1) === 0x2a) {
      i = skipBlockComment(code, i + 2);
      continue;
    }
    break;
  }
  return code.slice(i);
}

function stripTrailingSemicolon(code: string): string {
  const trimmed = code.trimEnd();
  if (trimmed.endsWith(";")) {
    return trimmed.slice(0, -1).trimEnd();
  }
  return trimmed;
}

export function serializeMacroValue(
  value: unknown,
  seen: Set<object> = new Set(),
): string {
  if (isRawCode(value)) {
    return value[RAW_CODE];
  }

  if (value === null) {
    return "null";
  }

  switch (typeof value) {
    case "undefined":
      return "undefined";
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "bigint":
      return `${value}n`;
    case "number":
      if (Number.isNaN(value)) {
        return "NaN";
      }
      if (value === Infinity) {
        return "Infinity";
      }
      if (value === -Infinity) {
        return "-Infinity";
      }
      if (Object.is(value, -0)) {
        return "-0";
      }
      return String(value);
    case "symbol": {
      const key = Symbol.keyFor(value);
      if (key !== undefined) {
        return `Symbol.for(${JSON.stringify(key)})`;
      }
      throw new MacroSerializeError(
        "Macro returned a non-global Symbol, which cannot be serialized into TypeScript.",
      );
    }
    case "function":
      throw new MacroSerializeError(
        "Macro returned a function, which cannot be serialized into TypeScript (use raw(...) to emit code).",
      );
    case "object":
      break;
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new MacroSerializeError(
      "Macro returned a circular object reference, which cannot be serialized into TypeScript.",
    );
  }
  seen.add(obj);

  try {
    const tag = Object.prototype.toString.call(obj);
    if (Array.isArray(obj) || tag === "[object Array]") {
      const arr = obj as unknown[];
      const items = arr.map((item) => serializeMacroValue(item, seen));
      return `[${items.join(", ")}]`;
    }

    if (tag === "[object Date]") {
      const time = Date.prototype.getTime.call(obj);
      return Number.isNaN(time)
        ? "new Date(NaN)"
        : `new Date(${JSON.stringify(Date.prototype.toISOString.call(obj))})`;
    }

    if (tag === "[object RegExp]") {
      return RegExp.prototype.toString.call(obj);
    }

    if (tag === "[object Set]") {
      const items = Array.from(obj as Set<unknown>, (item) =>
        serializeMacroValue(item, seen),
      );
      return `new Set([${items.join(", ")}])`;
    }

    if (tag === "[object Map]") {
      const entries = Array.from(
        obj as Map<unknown, unknown>,
        ([k, v]) => `[${serializeMacroValue(k, seen)}, ${serializeMacroValue(v, seen)}]`,
      );
      return `new Map([${entries.join(", ")}])`;
    }

    const props = Object.entries(obj).map(([key, propValue]) => {
      const formattedKey = IDENTIFIER_PATTERN.test(key)
        ? key
        : JSON.stringify(key);
      return `${formattedKey}: ${serializeMacroValue(propValue, seen)}`;
    });
    return props.length === 0 ? "{}" : `{ ${props.join(", ")} }`;
  } finally {
    seen.delete(obj);
  }
}

function isRawCode(value: unknown): value is RawCode {
  return (
    typeof value === "object" &&
    value !== null &&
    RAW_CODE in value &&
    typeof (value as RawCode)[RAW_CODE] === "string"
  );
}

class MacroSerializeError extends Error {}

function classifyMacroError(error: unknown): { code: number; message: string } {
  if (error instanceof MacroSerializeError) {
    return { code: DIAGNOSTIC_MACRO_SERIALIZE_ERROR, message: error.message };
  }
  if (error instanceof SyntaxError) {
    return {
      code: DIAGNOSTIC_MACRO_SYNTAX_ERROR,
      message: `Macro syntax error: ${error.message}`,
    };
  }
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return {
    code: DIAGNOSTIC_MACRO_RUNTIME_ERROR,
    message: `Macro execution error: ${text}`,
  };
}
