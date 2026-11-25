import {
  SpanMapKind,
  type MapperDiagnostic,
  type MappedDiagnosticDirective,
  type MappedOutput,
  type PositionEncoding,
  type SpanMapping,
  type TransformResult,
} from "./protocol.ts";
import {
  htmlNamedCharacterReferences,
  maxNamedCharacterReferenceLength,
} from "./html-named-character-references.ts";
import * as CharCode from "./char-codes.ts";

const MODULE_MARKER = "\nexport {};\n";
const EVENT_HANDLER_PREFIX = "void function(event){\n";
const EVENT_HANDLER_SUFFIX = "\n}";
const RAW_TEXT_ELEMENTS = new Set([
  "iframe",
  "noembed",
  "noframes",
  "style",
  "textarea",
  "title",
  "xmp",
]);

// https://mimesniff.spec.whatwg.org/#javascript-mime-type
const JAVASCRIPT_MIME_TYPES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);

const TYPESCRIPT_MIME_TYPES = new Set([
  "application/typescript",
  "text/typescript",
]);

// Browsers only treat a fixed set of on* attributes as event handlers; any
// other attribute starting with "on" is ordinary data and must not be compiled.
// https://html.spec.whatwg.org/multipage/webappapis.html#event-handlers-on-elements,-document-objects,-and-window-objects
// plus handlers contributed by Pointer Events, Touch Events, CSS Animations,
// CSS Transitions, Fullscreen, Selection, and Encrypted Media Extensions.
const EVENT_HANDLER_ATTRIBUTES = new Set([
  "onabort",
  "onafterprint",
  "onanimationcancel",
  "onanimationend",
  "onanimationiteration",
  "onanimationstart",
  "onauxclick",
  "onbeforeinput",
  "onbeforematch",
  "onbeforeprint",
  "onbeforetoggle",
  "onbeforeunload",
  "onblur",
  "oncancel",
  "oncanplay",
  "oncanplaythrough",
  "onchange",
  "onclick",
  "onclose",
  "oncommand",
  "oncontextlost",
  "oncontextmenu",
  "oncontextrestored",
  "oncopy",
  "oncuechange",
  "oncut",
  "ondblclick",
  "ondrag",
  "ondragend",
  "ondragenter",
  "ondragleave",
  "ondragover",
  "ondragstart",
  "ondrop",
  "ondurationchange",
  "onemptied",
  "onencrypted",
  "onended",
  "onerror",
  "onfocus",
  "onformdata",
  "onfullscreenchange",
  "onfullscreenerror",
  "ongotpointercapture",
  "onhashchange",
  "oninput",
  "oninvalid",
  "onkeydown",
  "onkeypress",
  "onkeyup",
  "onlanguagechange",
  "onload",
  "onloadeddata",
  "onloadedmetadata",
  "onloadstart",
  "onlostpointercapture",
  "onmessage",
  "onmessageerror",
  "onmousedown",
  "onmouseenter",
  "onmouseleave",
  "onmousemove",
  "onmouseout",
  "onmouseover",
  "onmouseup",
  "onoffline",
  "ononline",
  "onpagehide",
  "onpagereveal",
  "onpageshow",
  "onpageswap",
  "onpaste",
  "onpause",
  "onplay",
  "onplaying",
  "onpointercancel",
  "onpointerdown",
  "onpointerenter",
  "onpointerleave",
  "onpointermove",
  "onpointerout",
  "onpointerover",
  "onpointerrawupdate",
  "onpointerup",
  "onpopstate",
  "onprogress",
  "onratechange",
  "onrejectionhandled",
  "onreset",
  "onresize",
  "onscroll",
  "onscrollend",
  "onsecuritypolicyviolation",
  "onseeked",
  "onseeking",
  "onselect",
  "onselectionchange",
  "onselectstart",
  "onslotchange",
  "onstalled",
  "onstorage",
  "onsubmit",
  "onsuspend",
  "ontimeupdate",
  "ontoggle",
  "ontouchcancel",
  "ontouchend",
  "ontouchmove",
  "ontouchstart",
  "ontransitioncancel",
  "ontransitionend",
  "ontransitionrun",
  "ontransitionstart",
  "onunhandledrejection",
  "onunload",
  "onvolumechange",
  "onwaiting",
  "onwaitingforkey",
  "onwebkitanimationend",
  "onwebkitanimationiteration",
  "onwebkitanimationstart",
  "onwebkittransitionend",
  "onwheel",
]);

type ScriptExtension = Extract<MappedOutput["extension"], ".js" | ".ts">;

interface ScriptKind {
  extension: ScriptExtension;
  module: boolean;
}

interface ScriptBlock {
  extension: ScriptExtension;
  module: boolean;
  sourceLength: number;
  sourceStart: number;
  text: string;
  mappings: SpanMapping[];
}

interface HtmlAttribute {
  name: string;
  valueEnd: number;
  valueStart: number;
}

interface OpeningTag {
  attributes: HtmlAttribute[];
  end: number;
  name: string;
}

interface HtmlTransformResult extends TransformResult {
  supplemental: MappedOutput[];
}

interface DecodedCharacterReference {
  length: number;
  text: string;
}

interface DecodedAttributeValue {
  mappings: SpanMapping[];
  text: string;
}

/**
 * Maps inline scripts and event handler attributes in an HTML document to
 * JavaScript compiler inputs. Each script and event handler gets its own
 * supplemental input, mirroring the browser's per-script parse boundaries.
 * Classic scripts still share declarations through TypeScript's global scope.
 */
export function transformHtml(
  content: string,
  positionEncoding: PositionEncoding,
): HtmlTransformResult {
  const result: HtmlTransformResult = {
    // We don't want our files to be importable at all.
    // So the primary output is essentially empty.
    extension: ".js",
    text: "",

    // The supplemental outputs contain the actual script contents.
    supplemental: findScripts(content).map((script) => ({
      text: script.module ? script.text + MODULE_MARKER : script.text,
      extension: script.extension,
      mappings: script.mappings,
    })),
  };

  return positionEncoding === "utf-8"
    ? encodeUtf8TransformResult(result, content)
    : result;
}

export function isPositionInScript(content: string, position: number): boolean {
  return findScripts(content).some((script) => {
    return (
      position >= script.sourceStart &&
      position <= script.sourceStart + script.sourceLength
    );
  });
}

function findScripts(content: string): ScriptBlock[] {
  const scripts: ScriptBlock[] = [];
  let position = 0;

  while (position < content.length) {
    const tagStart = content.indexOf("<", position);
    if (tagStart === -1) {
      break;
    }

    if (content.startsWith("<!--", tagStart)) {
      const commentEnd = content.indexOf("-->", tagStart + 4);
      position = commentEnd === -1 ? content.length : commentEnd + 3;
      continue;
    }

    const opening = readOpeningTag(content, tagStart);
    if (!opening) {
      position = tagStart + 1;
      continue;
    }

    for (const attribute of opening.attributes) {
      if (isEventHandlerAttribute(attribute.name)) {
        scripts.push(createEventHandlerScript(content, attribute));
      }
    }

    if (opening.name === "plaintext") {
      break;
    }

    if (opening.name !== "script" && !RAW_TEXT_ELEMENTS.has(opening.name)) {
      position = opening.end;
      continue;
    }

    const closingStart = opening.name === "script"
      ? findScriptEnd(content, opening.end)
      : findClosingTag(content, opening.end, opening.name);
    // The body of a <script src> is never executed, so don't type-check it.
    const kind = opening.name === "script" && !hasAttribute(opening.attributes, "src")
      ? getScriptKind(content, opening.attributes)
      : undefined;
    if (kind) {
      const contentEnd = closingStart === -1 ? content.length : closingStart;
      const text = content.slice(opening.end, contentEnd);
      scripts.push({
        extension: kind.extension,
        mappings: [[0, text.length, opening.end, text.length, SpanMapKind.Verbatim]],
        module: kind.module,
        sourceLength: text.length,
        sourceStart: opening.end,
        text,
      });
    }

    if (closingStart === -1) {
      break;
    }
    position = Math.min(findTagEnd(content, closingStart) + 1, content.length);
  }

  return scripts;
}

function readOpeningTag(
  content: string,
  start: number,
): OpeningTag | undefined {
  let position = start + 1;
  if (!isAsciiAlpha(content.charCodeAt(position))) {
    return undefined;
  }

  const nameStart = position;
  while (isTagNameCharacter(content.charCodeAt(position))) {
    position++;
  }
  if (nameStart === position) {
    return undefined;
  }

  const end = findTagEnd(content, position);
  if (end >= content.length) {
    return undefined;
  }

  return {
    attributes: readAttributes(content, position, end),
    end: end + 1,
    name: content.slice(nameStart, position).toLowerCase(),
  };
}

function readAttributes(
  content: string,
  start: number,
  end: number,
): HtmlAttribute[] {
  const attributes: HtmlAttribute[] = [];
  const seen = new Set<string>();
  let position = start;

  // Duplicate attributes are a parse error; the browser keeps the first one.
  function addAttribute(attribute: HtmlAttribute): void {
    if (!seen.has(attribute.name)) {
      seen.add(attribute.name);
      attributes.push(attribute);
    }
  }

  while (position < end) {
    while (
      isSpace(content.charCodeAt(position)) ||
      content.charCodeAt(position) === CharCode.Slash
    ) {
      position++;
    }
    if (position >= end) {
      break;
    }

    const nameStart = position;
    while (
      position < end &&
      !isAttributeSeparator(content.charCodeAt(position))
    ) {
      position++;
    }
    if (nameStart === position) {
      position++;
      continue;
    }

    const name = content.slice(nameStart, position).toLowerCase();
    while (isSpace(content.charCodeAt(position))) {
      position++;
    }

    if (content.charCodeAt(position) !== CharCode.Equals) {
      addAttribute({ name, valueEnd: position, valueStart: position });
      continue;
    }

    position++;
    while (isSpace(content.charCodeAt(position))) {
      position++;
    }

    const quote = content.charCodeAt(position);
    if (quote === CharCode.DoubleQuote || quote === CharCode.SingleQuote) {
      const valueStart = ++position;
      while (position < end && content.charCodeAt(position) !== quote) {
        position++;
      }
      addAttribute({ name, valueEnd: position, valueStart });
      if (position < end) {
        position++;
      }
      continue;
    }

    const valueStart = position;
    while (position < end && !isSpace(content.charCodeAt(position))) {
      position++;
    }
    addAttribute({ name, valueEnd: position, valueStart });
  }

  return attributes;
}

function findClosingTag(content: string, start: number, name: string): number {
  let position = start;

  // Compare ASCII case-insensitively per character rather than lowercasing
  // the whole document and comparing. This is for both efficiency and correctness.
  // `toLowerCase()` doesn't preserve length (e.g. Turkish I/i where `\u0130` maps to `\u0069\u0307`),
  // and that can break index calculations.
  while ((position = content.indexOf("</", position)) !== -1) {
    if (isTagNamed(content, position + 2, name)) {
      return position;
    }
    position += 2;
  }

  return -1;
}

// https://html.spec.whatwg.org/multipage/parsing.html#script-data-escaped-state
// Inside <script>, `<!--` enters an escaped state where a nested `<script`
// starts a double-escaped region whose `</script>` does not end the element.
// `-->` returns to ordinary script data from either escaped state.
function findScriptEnd(content: string, start: number): number {
  const Data = 0;
  const Escaped = 1;
  const DoubleEscaped = 2;
  let state: 0 | 1 | 2 = Data;
  let position = start;
  let dashes = -2;

  while (position < content.length) {
    const lessThan = content.indexOf("<", position);
    if (state !== Data) {
      // -1 is sticky: once absent after a position it stays absent.
      if (dashes !== -1 && dashes < position) {
        dashes = content.indexOf("-->", position);
      }
      if (dashes !== -1 && (lessThan === -1 || dashes < lessThan)) {
        state = Data;
        position = dashes + 3;
        continue;
      }
    }
    if (lessThan === -1) {
      break;
    }
    position = lessThan;

    if (content.charCodeAt(position + 1) === CharCode.Slash) {
      if (isTagNamed(content, position + 2, "script")) {
        if (state !== DoubleEscaped) {
          return position;
        }
        state = Escaped;
        position += 2 + "script".length;
        continue;
      }
      position += 2;
      continue;
    }

    if (state === Data && content.startsWith("<!--", position)) {
      state = Escaped;
      // Leave the `--` visible so `<!-->` and `<!--->` close immediately.
      position += 2;
      continue;
    }
    if (state === Escaped && isTagNamed(content, position + 1, "script")) {
      state = DoubleEscaped;
      position += 1 + "script".length;
      continue;
    }
    position++;
  }

  return -1;
}

function isTagNamed(content: string, start: number, lowerName: string): boolean {
  return (
    matchesAsciiCaseInsensitive(content, start, lowerName) &&
    isClosingTagNameTerminator(content.charCodeAt(start + lowerName.length))
  );
}

function matchesAsciiCaseInsensitive(
  content: string,
  start: number,
  lowerName: string,
): boolean {
  if (start + lowerName.length > content.length) {
    return false;
  }
  for (let index = 0; index < lowerName.length; index++) {
    let code = content.charCodeAt(start + index);
    if (code >= CharCode.A && code <= CharCode.Z) {
      code += CharCode.a - CharCode.A;
    }
    if (code !== lowerName.charCodeAt(index)) {
      return false;
    }
  }
  return true;
}

// Mirrors the tokenizer's attribute states: a quote only delimits a value when
// it follows `=`, so `<p title=don't>` ends at the `>` rather than swallowing
// text until the next `'`.
function findTagEnd(content: string, start: number): number {
  const Attributes = 0;
  const BeforeValue = 1;
  const Quoted = 2;
  const Unquoted = 3;
  let state: 0 | 1 | 2 | 3 = Attributes;
  let quote = 0;

  for (let position = start; position < content.length; position++) {
    const character = content.charCodeAt(position);
    switch (state) {
      case Attributes:
        if (character === CharCode.GreaterThan) {
          return position;
        }
        if (character === CharCode.Equals) {
          state = BeforeValue;
        }
        break;
      case BeforeValue:
        if (isSpace(character)) {
          break;
        }
        if (character === CharCode.GreaterThan) {
          return position;
        }
        if (
          character === CharCode.DoubleQuote ||
          character === CharCode.SingleQuote
        ) {
          quote = character;
          state = Quoted;
        } else {
          state = Unquoted;
        }
        break;
      case Quoted:
        if (character === quote) {
          state = Attributes;
        }
        break;
      case Unquoted:
        if (character === CharCode.GreaterThan) {
          return position;
        }
        if (isSpace(character)) {
          state = Attributes;
        }
        break;
    }
  }
  return content.length;
}

// https://html.spec.whatwg.org/multipage/scripting.html#prepare-the-script-element
// Anything that isn't a JavaScript MIME type, "module", or (our extension)
// a TypeScript MIME type is a data block whose content is never executed.
function getScriptKind(
  content: string,
  attributes: readonly HtmlAttribute[],
): ScriptKind | undefined {
  const type = getTypeAttribute(content, attributes);
  if (type === undefined || type === "") {
    return { extension: ".js", module: false };
  }
  if (type === "module") {
    return { extension: ".js", module: true };
  }

  const essence = type.split(";", 1)[0].trim();
  if (JAVASCRIPT_MIME_TYPES.has(essence)) {
    return { extension: ".js", module: false };
  }
  if (TYPESCRIPT_MIME_TYPES.has(essence)) {
    return { extension: ".ts", module: false };
  }
  return undefined;
}

function hasAttribute(
  attributes: readonly HtmlAttribute[],
  name: string,
): boolean {
  return attributes.some((attribute) => attribute.name === name);
}

function getTypeAttribute(
  content: string,
  attributes: readonly HtmlAttribute[],
): string | undefined {
  for (const attribute of attributes) {
    if (attribute.name === "type") {
      return decodeAttributeValue(
        content.slice(attribute.valueStart, attribute.valueEnd),
        attribute.valueStart,
      ).text.trim().toLowerCase();
    }
  }

  return undefined;
}

function createEventHandlerScript(
  content: string,
  attribute: HtmlAttribute,
): ScriptBlock {
  const sourceLength = attribute.valueEnd - attribute.valueStart;
  const decoded = decodeAttributeValue(
    content.slice(attribute.valueStart, attribute.valueEnd),
    attribute.valueStart,
  );
  const mappings = decoded.mappings.map((mapping) =>
    offsetMapping(mapping, EVENT_HANDLER_PREFIX.length)
  );

  return {
    extension: ".js",
    mappings,
    module: false,
    sourceLength,
    sourceStart: attribute.valueStart,
    text: EVENT_HANDLER_PREFIX + decoded.text + EVENT_HANDLER_SUFFIX,
  };
}

function offsetMapping(
  mapping: SpanMapping,
  virtualOffset: number,
): SpanMapping {
  const [virtualStart, virtualLength, originalStart, originalLength, kind, features] =
    mapping;
  return features === undefined
    ? [
        virtualStart + virtualOffset,
        virtualLength,
        originalStart,
        originalLength,
        kind,
      ]
    : [
        virtualStart + virtualOffset,
        virtualLength,
        originalStart,
        originalLength,
        kind,
        features,
      ];
}

function encodeUtf8TransformResult(
  result: HtmlTransformResult,
  originalText: string,
): HtmlTransformResult {
  const original = new Utf8OffsetConverter(originalText);
  const encoded: HtmlTransformResult = {
    ...result,
    ...encodeUtf8MappedOutput(result, original),
    supplemental: result.supplemental.map((output) =>
      encodeUtf8MappedOutput(output, original)
    ),
  };

  if (result.diagnostics !== undefined) {
    encoded.diagnostics = result.diagnostics.map((diagnostic) =>
      encodeUtf8Diagnostic(diagnostic, original)
    );
  }

  return encoded;
}

function encodeUtf8MappedOutput(
  output: MappedOutput,
  original: Utf8OffsetConverter,
): MappedOutput {
  const encoded: MappedOutput = { ...output };
  const virtual = new Utf8OffsetConverter(output.text);

  if (output.mappings !== undefined) {
    encoded.mappings = output.mappings.map((mapping) =>
      encodeUtf8Mapping(mapping, virtual, original)
    );
  }

  if (output.diagnosticDirectives !== undefined) {
    encoded.diagnosticDirectives = {
      ...output.diagnosticDirectives,
      directives: output.diagnosticDirectives.directives.map((directive) =>
        encodeUtf8Directive(directive, virtual, original)
      ),
    };
  }

  return encoded;
}

function encodeUtf8Mapping(
  mapping: SpanMapping,
  virtual: Utf8OffsetConverter,
  original: Utf8OffsetConverter,
): SpanMapping {
  const [virtualStart, virtualLength, originalStart, originalLength, kind, features] =
    mapping;
  const encoded: SpanMapping = [
    virtual.offset(virtualStart),
    virtual.length(virtualStart, virtualLength),
    original.offset(originalStart),
    original.length(originalStart, originalLength),
    kind,
  ];
  if (features !== undefined) {
    encoded.push(features);
  }
  return encoded;
}

function encodeUtf8Directive(
  directive: MappedDiagnosticDirective,
  virtual: Utf8OffsetConverter,
  original: Utf8OffsetConverter,
): MappedDiagnosticDirective {
  const [
    originalStart,
    originalLength,
    virtualStart,
    virtualEnd,
    policy,
    unusedExpectDirectiveIndex,
  ] = directive;
  const encoded: MappedDiagnosticDirective = [
    original.offset(originalStart),
    original.length(originalStart, originalLength),
    virtual.offset(virtualStart),
    virtual.offset(virtualEnd),
    policy,
  ];
  if (unusedExpectDirectiveIndex !== undefined) {
    encoded.push(unusedExpectDirectiveIndex);
  }
  return encoded;
}

function encodeUtf8Diagnostic(
  diagnostic: MapperDiagnostic,
  original: Utf8OffsetConverter,
): MapperDiagnostic {
  return {
    ...diagnostic,
    start: original.offset(diagnostic.start),
    length: original.length(diagnostic.start, diagnostic.length),
  };
}

/**
 * Converts UTF-16 offsets to UTF-8 byte offsets. Keeps a cursor so that
 * ascending queries (the common case for mappings) are amortized O(1)
 * rather than rescanning from the start of the text each time.
 */
class Utf8OffsetConverter {
  readonly #text: string;
  #utf16Position = 0;
  #utf8Position = 0;

  constructor(text: string) {
    this.#text = text;
  }

  offset(utf16Offset: number): number {
    if (utf16Offset < this.#utf16Position) {
      this.#utf16Position = 0;
      this.#utf8Position = 0;
    }

    const text = this.#text;
    const end = Math.min(utf16Offset, text.length);
    let utf16 = this.#utf16Position;
    let utf8 = this.#utf8Position;
    while (utf16 < end) {
      const code = text.charCodeAt(utf16);
      if (code < 0x80) {
        utf8 += 1;
        utf16 += 1;
      } else if (code < 0x800) {
        utf8 += 2;
        utf16 += 1;
      } else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        utf16 + 1 < end &&
        (text.charCodeAt(utf16 + 1) & 0xfc00) === 0xdc00
      ) {
        utf8 += 4;
        utf16 += 2;
      } else {
        // Includes lone surrogates, which encode as U+FFFD (3 bytes).
        utf8 += 3;
        utf16 += 1;
      }
    }

    this.#utf16Position = utf16;
    this.#utf8Position = utf8;
    return utf8;
  }

  length(utf16Start: number, utf16Length: number): number {
    const start = this.offset(utf16Start);
    return this.offset(utf16Start + utf16Length) - start;
  }
}

function decodeAttributeValue(
  value: string,
  sourceStart: number,
): DecodedAttributeValue {
  let decoded = "";
  const mappings: SpanMapping[] = [];
  let sourcePosition = 0;
  let verbatimStart = 0;

  while ((sourcePosition = value.indexOf("&", sourcePosition)) !== -1) {
    const reference = decodeCharacterReference(value, sourcePosition);
    if (!reference) {
      sourcePosition++;
      continue;
    }

    appendVerbatim(value, verbatimStart, sourcePosition);
    const generatedStart = decoded.length;
    decoded += value.slice(verbatimStart, sourcePosition);
    decoded += reference.text;
    mappings.push([
      generatedStart + sourcePosition - verbatimStart,
      reference.text.length,
      sourceStart + sourcePosition,
      reference.length,
      SpanMapKind.Atom,
    ]);

    sourcePosition += reference.length;
    verbatimStart = sourcePosition;
  }

  appendVerbatim(value, verbatimStart, value.length);
  decoded += value.slice(verbatimStart);
  return { mappings, text: decoded };

  function appendVerbatim(
    source: string,
    start: number,
    end: number,
  ): void {
    if (start === end && (mappings.length !== 0 || value.length !== 0)) {
      return;
    }
    mappings.push([
      decoded.length,
      end - start,
      sourceStart + start,
      end - start,
      SpanMapKind.Verbatim,
    ]);
  }
}

function decodeCharacterReference(
  value: string,
  start: number,
): DecodedCharacterReference | undefined {
  const nameStart = start + 1;
  if (value.charCodeAt(nameStart) === CharCode.Hash) {
    return decodeNumericCharacterReference(value, start);
  }

  const maxEnd = Math.min(
    value.length,
    nameStart + maxNamedCharacterReferenceLength,
  );
  for (let end = maxEnd; end > nameStart; end--) {
    const name = value.slice(nameStart, end);
    if (!Object.hasOwn(htmlNamedCharacterReferences, name)) {
      continue;
    }
    const decoded = htmlNamedCharacterReferences[name];

    if (
      name.charCodeAt(name.length - 1) !== CharCode.Semicolon &&
      (isAsciiAlphaNumeric(value.charCodeAt(end)) ||
        value.charCodeAt(end) === CharCode.Equals)
    ) {
      return undefined;
    }
    return { length: end - start, text: decoded };
  }

  return undefined;
}

function decodeNumericCharacterReference(
  value: string,
  start: number,
): DecodedCharacterReference | undefined {
  let position = start + 2;
  let radix = 10;
  const radixMarker = value.charCodeAt(position);
  if (radixMarker === CharCode.x || radixMarker === CharCode.X) {
    position++;
    radix = 16;
  }

  const digitsStart = position;
  while (
    radix === 16
      ? isAsciiHexDigit(value.charCodeAt(position))
      : isAsciiDigit(value.charCodeAt(position))
  ) {
    position++;
  }
  if (position === digitsStart) {
    return undefined;
  }

  const codePoint = normalizeNumericCharacterReference(
    Number.parseInt(value.slice(digitsStart, position), radix),
  );
  if (value.charCodeAt(position) === CharCode.Semicolon) {
    position++;
  }
  return {
    length: position - start,
    text: String.fromCodePoint(codePoint),
  };
}

function normalizeNumericCharacterReference(codePoint: number): number {
  if (
    codePoint === 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return 0xfffd;
  }

  return NUMERIC_CHARACTER_REFERENCE_REPLACEMENTS.get(codePoint) ?? codePoint;
}

const NUMERIC_CHARACTER_REFERENCE_REPLACEMENTS = new Map([
  [0x80, 0x20ac],
  [0x82, 0x201a],
  [0x83, 0x0192],
  [0x84, 0x201e],
  [0x85, 0x2026],
  [0x86, 0x2020],
  [0x87, 0x2021],
  [0x88, 0x02c6],
  [0x89, 0x2030],
  [0x8a, 0x0160],
  [0x8b, 0x2039],
  [0x8c, 0x0152],
  [0x8e, 0x017d],
  [0x91, 0x2018],
  [0x92, 0x2019],
  [0x93, 0x201c],
  [0x94, 0x201d],
  [0x95, 0x2022],
  [0x96, 0x2013],
  [0x97, 0x2014],
  [0x98, 0x02dc],
  [0x99, 0x2122],
  [0x9a, 0x0161],
  [0x9b, 0x203a],
  [0x9c, 0x0153],
  [0x9e, 0x017e],
  [0x9f, 0x0178],
]);

function isEventHandlerAttribute(name: string): boolean {
  return EVENT_HANDLER_ATTRIBUTES.has(name);
}

// Out-of-range charCodeAt yields NaN, which fails every comparison below,
// so callers don't need separate end-of-input checks.
function isTagNameCharacter(code: number): boolean {
  return (
    isAsciiAlphaNumeric(code) ||
    code === CharCode.Colon ||
    code === CharCode.Minus
  );
}

function isAttributeSeparator(code: number): boolean {
  return (
    Number.isNaN(code) ||
    isSpace(code) ||
    code === CharCode.Equals ||
    code === CharCode.Slash
  );
}

function isClosingTagNameTerminator(code: number): boolean {
  return (
    code === CharCode.GreaterThan || code === CharCode.Slash || isSpace(code)
  );
}

function isSpace(code: number): boolean {
  return (
    code === CharCode.Tab ||
    code === CharCode.LineFeed ||
    code === CharCode.FormFeed ||
    code === CharCode.CarriageReturn ||
    code === CharCode.Space
  );
}

function isAsciiAlphaNumeric(code: number): boolean {
  return isAsciiDigit(code) || isAsciiAlpha(code);
}

function isAsciiAlpha(code: number): boolean {
  return (
    (code >= CharCode.A && code <= CharCode.Z) ||
    (code >= CharCode.a && code <= CharCode.z)
  );
}

function isAsciiDigit(code: number): boolean {
  return code >= CharCode.Digit0 && code <= CharCode.Digit9;
}

function isAsciiHexDigit(code: number): boolean {
  return (
    isAsciiDigit(code) ||
    (code >= CharCode.A && code <= CharCode.F) ||
    (code >= CharCode.a && code <= CharCode.f)
  );
}
