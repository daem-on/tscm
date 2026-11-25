import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type {
  JsonRpcRequest,
  JsonRpcResponse,
} from "../src/json-rpc.ts";
import type {
  TransformResult,
} from "../src/protocol.ts";

test("serves the content mapper protocol over stdio", async (t) => {
  const workingDirectory = await mkdtemp(join(tmpdir(), "dhtml-mapper-"));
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
      diagnosticSource: "dhtml",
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

  const classicText = 'let classic = "😀";';
  const content =
    `😀<script>${classicText}</script>` +
    '<script type="module">const fenced = "```";</script>';
  const transformed = readMessage(child.stdout);
  writeMessage(child.stdin, {
    jsonrpc: "2.0",
    id: 3,
    method: "transform",
    params: {
      fileName: "index.dhtml",
      content,
      projectHandle: "project-1",
    },
  });
  const transformResponse =
    (await transformed) as JsonRpcResponse<TransformResult>;
  assert.equal(transformResponse.result.text, "");
  assert.equal(transformResponse.result.extension, ".js");
  assert.equal(transformResponse.result.supplemental?.length, 2);
  assert.equal(transformResponse.result.supplemental?.[0].text, classicText);
  assert.equal(transformResponse.result.supplemental?.[0].extension, ".js");
  assert.deepEqual(transformResponse.result.supplemental?.[0].mappings, [
    [
      0,
      Buffer.byteLength(classicText),
      Buffer.byteLength(content.slice(0, content.indexOf(classicText))),
      Buffer.byteLength(classicText),
      0,
    ],
  ]);
  assert.equal(
    transformResponse.result.supplemental?.[1].text,
    'const fenced = "```";\nexport {};\n',
  );
  assert.equal(transformResponse.result.supplemental?.[1].extension, ".js");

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
