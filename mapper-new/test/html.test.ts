import assert from "node:assert/strict";
import test from "node:test";

import { isPositionInScript, transformHtml } from "../src/html.ts";

test("puts each classic script in its own global-scope output", () => {
  const content = [
    "<script>const first = 1;</script>",
    "<main>ignored</main>",
    "<SCRIPT defer>console.log(first);</SCRIPT>",
  ].join("\n");

  const result = transformHtml(content, "utf-8");

  assert.equal(result.text, "");
  assert.equal(result.extension, ".js");
  assert.equal(result.mappings, undefined);
  assert.equal(result.supplemental.length, 2);
  assert.equal(result.supplemental[0].text, "const first = 1;");
  assert.equal(result.supplemental[1].text, "console.log(first);");
  assert.equal(result.supplemental[0].extension, ".js");
  assert.equal(result.supplemental[1].extension, ".js");
  assert.deepEqual(result.supplemental[0].mappings, [[0, 16, 8, 16, 0]]);
  assert.deepEqual(result.supplemental[1].mappings, [[0, 19, 69, 19, 0]]);
});

test("puts each module script in a distinct module scope", () => {
  const content = [
    "<script>var shared = 1;</script>",
    '<script type="module">const local = shared;</script>',
    "<script TYPE = module>const local = 2;</script>",
  ].join("\n");

  const result = transformHtml(content, "utf-8");

  assert.equal(result.text, "");
  assert.equal(result.supplemental.length, 3);
  assert.equal(result.supplemental[0].text, "var shared = 1;");
  assert.equal(result.supplemental[1].text, "const local = shared;\nexport {};\n");
  assert.equal(result.supplemental[2].text, "const local = 2;\nexport {};\n");
  assert.equal(result.supplemental[0].extension, ".js");
  assert.equal(result.supplemental[1].extension, ".js");
  assert.equal(result.supplemental[2].extension, ".js");
  assert.deepEqual(result.supplemental[0].mappings, [[0, 15, 8, 15, 0]]);
  assert.deepEqual(result.supplemental[1].mappings, [[0, 21, 55, 21, 0]]);
  assert.deepEqual(result.supplemental[2].mappings, [[0, 16, 108, 16, 0]]);
});

test("skips data blocks and recognizes JavaScript and TypeScript MIME types", () => {
  const content = [
    '<script type="application/ld+json">{"@context": "https://schema.org"}</script>',
    '<script type="importmap">{"imports": {}}</script>',
    '<script type="text/template"><div>{{name}}</div></script>',
    '<script type="text/javascript; charset=utf-8">classic();</script>',
    '<script type="">alsoClassic();</script>',
    '<script type="text/typescript">const typed: number = 1;</script>',
  ].join("\n");

  const result = transformHtml(content, "utf-8");

  assert.equal(result.supplemental.length, 3);
  assert.equal(result.supplemental[0].text, "classic();");
  assert.equal(result.supplemental[1].text, "alsoClassic();");
  assert.equal(result.supplemental[0].extension, ".js");
  assert.equal(result.supplemental[1].extension, ".js");
  assert.equal(result.supplemental[2].text, "const typed: number = 1;");
  assert.equal(result.supplemental[2].extension, ".ts");
  assert.equal(isPositionInScript(content, content.indexOf("@context")), false);
  assert.equal(isPositionInScript(content, content.indexOf("classic()")), true);
});

test("ignores the inline body of external scripts", () => {
  const content = [
    '<script src="lib.js">not executed</script>',
    '<script type="module" src="app.mjs">also not executed</script>',
    "<script>executed();</script>",
  ].join("\n");

  const result = transformHtml(content, "utf-8");

  assert.equal(result.supplemental.length, 1);
  assert.equal(result.supplemental[0].text, "executed();");
  assert.equal(isPositionInScript(content, content.indexOf("not executed")), false);
});

test("uses UTF-8 offsets and ignores scripts inside comments", () => {
  const content = [
    "😀",
    "<!-- <script>ignored()</script> -->",
    "<script>const value = '😀';</script>",
  ].join("\n");

  const result = transformHtml(content, "utf-8");

  assert.equal(result.text, "");
  assert.equal(result.supplemental.length, 1);
  assert.equal(result.supplemental[0].text, "const value = '😀';");
  assert.deepEqual(result.supplemental[0].mappings, [[0, 21, 49, 21, 0]]);
});

test("retains UTF-16 offsets when requested", () => {
  const content = "😀<script>const value = '😀';</script>";
  const result = transformHtml(content, "utf-16");

  assert.deepEqual(result.supplemental[0].mappings, [[0, 19, 10, 19, 0]]);
});

test("computes UTF-8 offsets across many mixed-width characters", () => {
  // 1-, 2-, 3-, and 4-byte characters before and inside each handler.
  const content = Array.from(
    { length: 50 },
    (_, index) => `<b>é€😀${index}</b><i onclick="f('é€😀${index}')">`,
  ).join("\n");

  const result = transformHtml(content, "utf-8");

  assert.equal(result.supplemental.length, 50);
  for (const [index, output] of result.supplemental.entries()) {
    const source = `f('é€😀${index}')`;
    const sourceStart = content.indexOf(source);
    const virtualStart = output.text.indexOf(source);
    assert.deepEqual(output.mappings, [
      [
        Buffer.byteLength(output.text.slice(0, virtualStart)),
        Buffer.byteLength(source),
        Buffer.byteLength(content.slice(0, sourceStart)),
        Buffer.byteLength(source),
        0,
      ],
    ]);
  }
});

test("handles quoted greater-than signs and unclosed scripts", () => {
  const content = '<script data-value=">">let x = 1;';
  const result = transformHtml(content, "utf-8");

  assert.equal(result.text, "");
  assert.equal(result.supplemental.length, 1);
  assert.equal(result.supplemental[0].text, "let x = 1;");
  assert.deepEqual(result.supplemental[0].mappings, [[0, 10, 23, 10, 0]]);
});

test("treats quotes outside attribute values as ordinary characters", () => {
  const content = [
    `<p title=don't>text</p>`,
    `<p it's=1 onclick="first()">`,
    `<p title = "a>b" onclick='second()'>`,
  ].join("\n");
  const result = transformHtml(content, "utf-8");

  assert.deepEqual(
    result.supplemental.map((output) => output.text),
    ["void function(event){\nfirst()\n}", "void function(event){\nsecond()\n}"],
  );
});

test("models the script data escaped states", () => {
  const escaped = [
    "<!--",
    'document.write("<script>inner()<\\/script>");',
    'document.write("<script>other()</script>");',
    "-->",
    "after();",
  ].join("\n");
  const content = [
    `<script>${escaped}</script>`,
    "<script><!-->immediate();</script>",
    "<script>if (a <!-- b) c();</script>",
    "<script>second();</script>",
  ].join("\n");
  const result = transformHtml(content, "utf-16");

  assert.deepEqual(
    result.supplemental.map((output) => output.text),
    [escaped, "<!-->immediate();", "if (a <!-- b) c();", "second();"],
  );
});

test("finds closing tags after characters whose lowercase form changes length", () => {
  // U+0130 lowercases to two UTF-16 code units.
  const content = [
    '<script>const s = "\u0130";</script>',
    "<script>second();</script>",
  ].join("\n");
  const result = transformHtml(content, "utf-16");

  assert.equal(result.supplemental.length, 2);
  assert.equal(result.supplemental[0].text, 'const s = "\u0130";');
  assert.equal(result.supplemental[1].text, "second();");
  assert.deepEqual(result.supplemental[0].mappings, [[0, 14, 8, 14, 0]]);
  assert.deepEqual(result.supplemental[1].mappings, [
    [0, 9, content.indexOf("second();"), 9, 0],
  ]);
});

test("puts each event handler attribute in a distinct function scope", () => {
  const content =
    `<button onclick="first()" ONFOCUS='second(event)' onblur=third()>`;
  const result = transformHtml(content, "utf-8");

  assert.equal(result.supplemental.length, 3);
  assert.equal(
    result.supplemental[0].text,
    "void function(event){\nfirst()\n}",
  );
  assert.equal(
    result.supplemental[1].text,
    "void function(event){\nsecond(event)\n}",
  );
  assert.equal(
    result.supplemental[2].text,
    "void function(event){\nthird()\n}",
  );
  assert.deepEqual(result.supplemental[0].mappings, [
    [22, 7, content.indexOf("first()"), 7, 0],
  ]);
  assert.deepEqual(result.supplemental[1].mappings, [
    [22, 13, content.indexOf("second(event)"), 13, 0],
  ]);
  assert.deepEqual(result.supplemental[2].mappings, [
    [22, 7, content.indexOf("third()"), 7, 0],
  ]);
});

test("decodes character references in event handler attributes", () => {
  const content =
    `<button onclick='say(&quot;hi&quot;) &amp;&amp; use(&#x1f600;, &copy;, &notit;, &constructor)'>`;
  const result = transformHtml(content, "utf-8");
  const handler = result.supplemental[0];

  assert.equal(
    handler.text,
    `void function(event){\nsay("hi") && use(😀, ©, &notit;, &constructor)\n}`,
  );
  assert.deepEqual(
    handler.mappings?.filter((mapping) => mapping[4] === 1),
    [
      [handler.text.indexOf('"'), 1, content.indexOf("&quot;"), 6, 1],
      [
        handler.text.indexOf('"', handler.text.indexOf('"') + 1),
        1,
        content.indexOf("&quot;", content.indexOf("&quot;") + 1),
        6,
        1,
      ],
      [handler.text.indexOf("&"), 1, content.indexOf("&amp;"), 5, 1],
      [
        handler.text.indexOf("&", handler.text.indexOf("&") + 1),
        1,
        content.indexOf("&amp;", content.indexOf("&amp;") + 1),
        5,
        1,
      ],
      [
        Buffer.byteLength(handler.text.slice(0, handler.text.indexOf("😀"))),
        4,
        content.indexOf("&#x1f600;"),
        9,
        1,
      ],
      [
        Buffer.byteLength(handler.text.slice(0, handler.text.indexOf("©"))),
        2,
        content.indexOf("&copy;"),
        6,
        1,
      ],
    ],
  );
});

test("honors only the first of duplicate attributes", () => {
  const content = [
    `<button onclick="first()" OnClick="second()">`,
    `<script type="module" type="text/template">kept();</script>`,
  ].join("\n");
  const result = transformHtml(content, "utf-8");

  assert.deepEqual(
    result.supplemental.map((output) => output.text),
    ["void function(event){\nfirst()\n}", "kept();\nexport {};\n"],
  );
  assert.equal(isPositionInScript(content, content.indexOf("second()")), false);
});

test("only compiles attributes that browsers treat as event handlers", () => {
  const content = [
    `<x-menu one="not js" only="not js" on-tap="handleTap" onfoo="not js">`,
    `<video onplay="play()" ONTOUCHSTART="touch()" onpointerdown="point()">`,
  ].join("\n");
  const result = transformHtml(content, "utf-8");

  assert.deepEqual(
    result.supplemental.map((output) => output.text),
    [
      "void function(event){\nplay()\n}",
      "void function(event){\ntouch()\n}",
      "void function(event){\npoint()\n}",
    ],
  );
  assert.equal(isPositionInScript(content, content.indexOf("handleTap")), false);
});

test("ignores event-like attributes in comments and raw text", () => {
  const content = [
    `<!-- <button onclick="comment()"> -->`,
    `<style><button onclick="style()"></style>`,
    `<textarea><button onclick="textarea()"></textarea>`,
    `<button onclick="actual()">`,
  ].join("\n");
  const result = transformHtml(content, "utf-8");

  assert.equal(result.supplemental.length, 1);
  assert.equal(
    result.supplemental[0].text,
    "void function(event){\nactual()\n}",
  );
  assert.equal(isPositionInScript(content, content.indexOf("comment()")), false);
  assert.equal(isPositionInScript(content, content.indexOf("style()")), false);
  assert.equal(isPositionInScript(content, content.indexOf("textarea()")), false);
  assert.equal(isPositionInScript(content, content.indexOf("actual()")), true);
});

test("identifies positions in script content", () => {
  const content = [
    "<!-- <script>ignored()</script> -->",
    '<SCRIPT data-value=">">const value = 1;</SCRIPT>',
    "<script></script>",
  ].join("\n");
  const scriptTag = content.indexOf("<SCRIPT");
  const scriptContent = content.indexOf("const value");
  const closingTag = content.indexOf("</SCRIPT>");
  const emptyScriptPosition = content.lastIndexOf("</script>");

  assert.equal(isPositionInScript(content, content.indexOf("ignored")), false);
  assert.equal(isPositionInScript(content, scriptTag + 1), false);
  assert.equal(isPositionInScript(content, scriptContent), true);
  assert.equal(isPositionInScript(content, closingTag), true);
  assert.equal(isPositionInScript(content, closingTag + 1), false);
  assert.equal(isPositionInScript(content, emptyScriptPosition), true);
});
