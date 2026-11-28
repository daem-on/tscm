# tscm

Compile-time macros in TypeScript with [Content Mappers](https://github.com/microsoft/typescript-go/pull/4712)

This is a demo project using the new Content Mappers API in TypeScript 7.1 to implement a language that is TypeScript with compile-time macros written in JavaScript.

For example, in a `.tscm` file:

```ts
const three = @{ 1 + 2 };
```

This will be converted into a virtual TypeScript source file:

```ts
const three = 3;
```

This happens **during type-checking**, even inside an IDE. While editing this `.tscm` file, can hover over the variable name to see that it has a constant `3` as its type. The TypeScript part of these files is fully supported by the TypeScript language server, while the macro parts are only JavaScript and are not type-checked. These files can be imported from any other source file in your project, and TypeScript will check it, as long as the content mapper is configured correctly.

## Example

```ts
@{
  // Compile-time definitions persist across macro blocks in this file.
  const METHODS = ["GET", "POST", "PUT", "DELETE"];
  const FIELDS = [
    ["id", "number"],
    ["title", "string"],
    ["published", "boolean"],
  ];

  function fib(n) {
    return n <= 1 ? n : fib(n - 1) + fib(n - 2);
  }
}

// Simple compile-time expression: @{ 1 + 2 } -> 3
export const three = @{ 1 + 2 };

// Compile-time computation of a lookup table
export const fibSequence = @{
  Array.from({ length: 8 }, (_, i) => fib(i))
} as const satisfies number[];

// Compile-time TypeScript type & interface generation via raw() and ident()
export type HttpMethod = @{ raw(METHODS.map((m) => quote(m)).join(" | ")) };

export interface @{ ident("Article" + "Dto") } {
  @{ raw(FIELDS.map(([name, type]) => `readonly ${name}: ${type};`).join("\n  ")) }
}

// Multi-statement macro block with return
export const methodCodes = @{
  const codes = {};
  METHODS.forEach((m, index) => {
    codes[m] = 100 + index;
  });
  return codes;
} as const satisfies Record<HttpMethod, number>;

export function describeArticle(article: ArticleDto, method: HttpMethod): string {
  return `${method} #${article.id}: ${article.title} (fib[7]=${fibSequence[7]})`;
}
```

You can see the complete project setup in the `example/` folder.

## Status

TypeScript 7.1 is currently in beta.

This project can currently only be used locally, it has no published versions.

## Setup

To try this out:
- Have Deno and Go installed
- `cd mapper-new && deno install && deno task compile`
	- This creates an `.exe` right now, look at the `package.json` for more details
- `cd example && deno install && deno task typecheck`
	- This should run without errors. Try to make an error in the source files to see if type-checking works.
- Run the VSCode extension in `vscode-extension/` using the launch config.
	-  Install the TypeScript 7 extension to use the beta version.
	- With this, you can open the example folder and have a fully featured TypeScript language server for `.tscm` files.

Based on https://github.com/DanielRosenwasser/content-mapper-sample

Software partially written with LLMs.
