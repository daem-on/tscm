#!/usr/bin/env node

import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { transformMacro, type TransformMacroOptions } from "./macro.ts";
import type {
  JsonRpcErrorResponse,
  JsonRpcId,
  JsonRpcRequest,
  JsonRpcResponse,
} from "./json-rpc.ts";
import type {
  CloseProjectParams,
  InitializeParams,
  InitializeResult,
  OpenProjectParams,
  OpenProjectResult,
  PositionEncoding,
  TransformParams,
  TransformResult,
} from "./protocol.ts";

const args = parseArgs({
  options: {
    logTransforms: {
      type: "boolean",
      default: false,
    },
  },
});

let logTransforms: ((contents: string) => string) | undefined;
let positionEncoding: PositionEncoding | undefined;
const openProjects = new Map<string, OpenProjectParams>();
if (args.values.logTransforms) {
  logTransforms = (contents: string) => {
    appendFileSync(join(import.meta.dirname!, `${process.pid}.mapped.md`), contents, "utf8");
    return contents;
  };
}

initialize();

function initialize(): void {
  const input = process.stdin;
  let buffer = Buffer.alloc(0);

  input.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    readMessages();
  });

  input.on("error", (error) => {
    console.error(error);
    process.exitCode = 1;
  });

  function readMessages(): void {
    while (true) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        return;
      }

      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const match = /^Content-Length:\s*(\d+)\s*$/im.exec(header);
      if (!match) {
        console.error("Missing Content-Length header");
        process.exitCode = 1;
        input.pause();
        return;
      }

      const length = Number(match[1]);
      const messageStart = headerEnd + 4;
      if (buffer.length < messageStart + length) {
        return;
      }

      const payload = buffer.subarray(messageStart, messageStart + length);
      buffer = buffer.subarray(messageStart + length);
      handleMessage(payload);
    }
  }
}

function handleMessage(payload: Buffer): void {
  let request: unknown;
  try {
    request = JSON.parse(payload.toString("utf8"));
  } catch {
    writeError(null, -32700, "Parse error");
    return;
  }

  if (!isJsonRpcRequest(request)) {
    writeError(null, -32600, "Invalid request");
    return;
  }

  try {
    switch (request.method) {
      case "initialize":
        writeResult(
          request.id,
          initializeProtocol(request.params as InitializeParams),
        );
        break;
      case "openProject":
        if (!isOpenProjectParams(request.params)) {
          writeError(
            request.id,
            -32602,
            "openProject requires string configFileName and projectHandle parameters and an object compilerOptions parameter",
          );
          break;
        }
        openProjects.set(request.params.projectHandle, request.params);
        writeResult(request.id, {} satisfies OpenProjectResult);
        break;
      case "transform":
        if (!isTransformParams(request.params)) {
          writeError(
            request.id,
            -32602,
            "transform requires string fileName, content, and projectHandle parameters",
          );
          break;
        }
        {
          if (positionEncoding === undefined) {
            throw new Error("The mapper has not been initialized");
          }
          const project = openProjects.get(request.params.projectHandle);
          if (project === undefined) {
            throw new Error(
              `Project has not been opened: ${request.params.projectHandle}`,
            );
          }
          const transformOptions: TransformMacroOptions = {
            fileName: request.params.fileName,
            compilerOptions: project.compilerOptions,
          };
          if (project.options !== undefined) {
            transformOptions.options = project.options;
          }
          const result = transformMacro(
            request.params.content,
            positionEncoding,
            transformOptions,
          );
          appendMappedResult(request.params.fileName, result);
          writeResult(request.id, result);
        }
        break;
      case "closeProject":
        if (!isCloseProjectParams(request.params)) {
          writeError(
            request.id,
            -32602,
            "closeProject requires a string projectHandle parameter",
          );
          break;
        }
        openProjects.delete(request.params.projectHandle);
        writeResult(request.id, null);
        break;
      default:
        writeError(request.id, -32601, `Method not found: ${request.method}`);
        break;
    }
  } catch (error) {
    writeError(request.id, -32603, error instanceof Error ? error.message : String(error));
  }
}

function isOpenProjectParams(value: unknown): value is OpenProjectParams {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as OpenProjectParams).configFileName === "string" &&
    typeof (value as OpenProjectParams).projectHandle === "string" &&
    isRecord((value as OpenProjectParams).compilerOptions) &&
    (
      (value as OpenProjectParams).options === undefined ||
      isRecord((value as OpenProjectParams).options)
    )
  );
}

function isTransformParams(value: unknown): value is TransformParams {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as TransformParams).fileName === "string" &&
    typeof (value as TransformParams).content === "string" &&
    typeof (value as TransformParams).projectHandle === "string"
  );
}

function isCloseProjectParams(value: unknown): value is CloseProjectParams {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as CloseProjectParams).projectHandle === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function appendMappedResult(
  fileName: string,
  result: TransformResult,
): void {
  const outputs = [
    { fileName, text: result.text },
    ...(result.supplemental ?? []).map((output, index) => {
      return {
        fileName: `${fileName}.${index}${output.extension}`,
        text: output.text,
      };
    }),
  ];
  const markdown = [
    `# ${headingText(fileName)}`,
    "",
    ...outputs.flatMap((output) => {
      const fence = codeFence(output.text);
      return [
        `## ${headingText(output.fileName)}`,
        "",
        `${fence}ts`,
        output.text,
        fence,
        "",
      ];
    }),
  ].join("\n");

  logTransforms?.(markdown);
}

function headingText(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

function codeFence(text: string): string {
  const longestRun = Math.max(
    0,
    ...Array.from(text.matchAll(/`+/g), (match) => match[0].length),
  );
  return "`".repeat(Math.max(3, longestRun + 1));
}

function initializeProtocol(params: InitializeParams): InitializeResult {
  const supportedEncodings = params?.positionEncodings;
  if (supportedEncodings?.includes("utf-8")) {
    positionEncoding = "utf-8";
  } else if (supportedEncodings?.includes("utf-16")) {
    positionEncoding = "utf-16";
  } else {
    throw new Error("The host does not support UTF-8 or UTF-16 positions");
  }

  return {
    positionEncoding,
    diagnosticSource: "tscm",
  };
}

function writeResult(id: JsonRpcId, result: unknown): void {
  const response: JsonRpcResponse = { jsonrpc: "2.0", id, result };
  writeMessage(response);
}

function writeError(id: JsonRpcId, code: number, message: string): void {
  const response: JsonRpcErrorResponse = {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
  writeMessage(response);
}

function writeMessage(message: JsonRpcResponse | JsonRpcErrorResponse): void {
  const payload = Buffer.from(JSON.stringify(message));
  process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`);
  process.stdout.write(payload);
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const request = value as Partial<JsonRpcRequest>;
  return (
    request.jsonrpc === "2.0" &&
    (typeof request.id === "string" || typeof request.id === "number") &&
    typeof request.method === "string"
  );
}
