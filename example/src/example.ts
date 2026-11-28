import {
  describeArticle,
  methodCodes,
  three,
  type ArticleDto,
  type HttpMethod,
} from "./demo.tscm";

const method: HttpMethod = "GET";
const article: ArticleDto = {
  id: three,
  title: "Compile-time macros in TypeScript",
  published: true,
};

const summary: string = describeArticle(article, method);
const code: number = methodCodes[method];

console.log(summary);
console.log(code);
