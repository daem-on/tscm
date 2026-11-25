import type {
  MappedDiagnosticDirective,
  MappedOutput,
  MapperDiagnostic,
  SpanMapping,
  TransformResult,
} from "./protocol.ts";

export function encodeUtf8TransformResult(
  result: TransformResult,
  originalContent: string,
): TransformResult {
  const original = new Utf8OffsetConverter(originalContent);
  const encoded: TransformResult = {
    ...result,
    ...encodeUtf8MappedOutput(result, original),
  };

  if (result.supplemental !== undefined) {
    encoded.supplemental = result.supplemental.map((output) =>
      encodeUtf8MappedOutput(output, original)
    );
  }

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
 * ascending queries are amortized O(1) rather than rescanning from start.
 */
export class Utf8OffsetConverter {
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
