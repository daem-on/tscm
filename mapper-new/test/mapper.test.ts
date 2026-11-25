import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type {
  JsonRpcRequest,
  JsonRpcResponse,
} from "../src/json-rpc.ts";
import { SpanMapKind, type TransformResult } from "../src/protocol.ts";

test("serves the tscm content mapper protocol over stdio", async (t) => {
  const workingDirectory = await mkdtemp(join(tmpdir(), "tscm-mapper-"));
  const mapperPath = fileURLToPath(new URL("../src/mapper.ts", import.meta.url));
  const child = spawn(
    process.execPath,
    [mapperPath],
    {
      cwd: workingDirectory,
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
    await rm(workingDirectory, { recursive: true, force: true });
  });

  const response = readMessage(child.stdout);
  writeMessage(child.stdin, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { positionEncodings: ["utf-8"] },
  });
  assert.deepEqual(await response, {
    jsonrpc: "2.0",
    id: 1,
    result: {
      positionEncoding: "utf-8",
      diagnosticSource: "tscm",
    },
  });

  const opened = readMessage(child.stdout);
  writeMessage(child.stdin, {
    jsonrpc: "2.0",
    id: 2,
    method: "openProject",
    params: {
      configFileName: join(workingDirectory, "tsconfig.json"),
      projectHandle: "project-1",
      compilerOptions: {},
    },
  });
  assert.deepEqual(await opened, {
    jsonrpc: "2.0",
    id: 2,
    result: {},
  });

  const content = 'const label = "😀";\nconst sum: number = @{ console.log("ok"); return 1 + 2; };\n';
  const transformed = readMessage(child.stdout);
  writeMessage(child.stdin, {
    jsonrpc: "2.0",
    id: 3,
    method: "transform",
    params: {
      fileName: join(workingDirectory, "index.tscm"),
      content,
      projectHandle: "project-1",
    },
  });
  const transformResponse =
    (await transformed) as JsonRpcResponse<TransformResult>;

  assert.equal(
    transformResponse.result.text,
    'const label = "😀";\nconst sum: number = 3;\n',
  );
  assert.equal(transformResponse.result.extension, ".ts");
  assert.equal(transformResponse.result.diagnostics, undefined);

  const macroStart = content.indexOf("@{");
  const macroEnd = content.indexOf("};") + 1;
  const prefixBytes = Buffer.byteLength(content.slice(0, macroStart));
  const macroBytes = Buffer.byteLength(content.slice(macroStart, macroEnd));
  assert.deepEqual(transformResponse.result.mappings, [
    [0, prefixBytes, 0, prefixBytes, SpanMapKind.Verbatim],
    [prefixBytes, 1, prefixBytes, macroBytes, SpanMapKind.Atom],
    [prefixBytes + 1, 2, prefixBytes + macroBytes, 2, SpanMapKind.Verbatim],
  ]);

  const closed = readMessage(child.stdout);
  writeMessage(child.stdin, {
    jsonrpc: "2.0",
    id: 4,
    method: "closeProject",
    params: { projectHandle: "project-1" },
  });
  assert.deepEqual(await closed, {
    jsonrpc: "2.0",
    id: 4,
    result: null,
  });
});

function writeMessage(
  stream: NodeJS.WritableStream,
  message: JsonRpcRequest,
): void {
  const payload = Buffer.from(JSON.stringify(message));
  stream.write(`Content-Length: ${payload.length}\r\n\r\n`);
  stream.write(payload);
}

function readMessage(stream: NodeJS.ReadableStream): Promise<JsonRpcResponse> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        return;
      }
      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1]);
      const start = headerEnd + 4;
      if (buffer.length < start + length) {
        return;
      }
      stream.off("data", onData);
      resolve(JSON.parse(buffer.subarray(start, start + length).toString("utf8")));
    };
    stream.on("data", onData);
    stream.once("error", reject);
  });
}
