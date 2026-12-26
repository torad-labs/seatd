// Finds messages in which the product refuses, or hands the work back to the person (`scripts/worth-check.ts` runs it).
// The person decides: a program does what was asked, or keeps the request and offers the choices. A message that names
// the `--flag` which does it anyway is such a choice.

import ts from "typescript";
import type { Finding } from "./test-worth.ts";

const PRODUCT_SOURCE = /^(?:apps|packages)\/[^/]+\/src\/(?!.*(?:\.test\.ts$|\/_[^/]*$)).*\.ts$/u;
const HANDS_BACK: readonly RegExp[] = [
  /(?<!\b(?:not|to|will|was|were|never|and) )\b(?:try|send|run|start|open|do) (?:it |that |this )?again\b(?!:)|\b(?:before|then) retry(?:ing)?\b/iu,
  /\b(?:stop|close|quit|end|finish|remove|delete|cancel)\b[^.;:]{0,60}\b(?:first\b(?! )|before (?:you|it|this|starting|running|enabling))/iu,
  /\bmove it aside\b/iu,
  /\bwait for (?:it|that|them)\b/iu,
  /\b(?:is|are) (?:already|still) (?:running|moving|busy|open|signing|being \w+)\b/iu,
  /\b(?:so |and |[;,] )nothing (?:was|has been) (?:done|changed|started|sent|saved|written)\b/iu,
];
const NAMES_A_FLAG = /--[a-z][a-z0-9-]*/u;
const SPACES = /\s+/gu;
const SAID_LENGTH = 100;

const isProductSource = (path: string): boolean => PRODUCT_SOURCE.test(path);

function textOf(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) {
    return node.text;
  }
  // What a template puts in stands as `…`.
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("…");
  }
  return undefined;
}

/** Every message of `texts`, the product's sources by their path from the root, that hands the work back. */
function handBacks(texts: ReadonlyMap<string, string>): Finding[] {
  const found: Finding[] = [];
  for (const [file, text] of texts) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      const said = textOf(node);
      if (
        said !== undefined &&
        !NAMES_A_FLAG.test(said) &&
        HANDS_BACK.some((pattern) => pattern.test(said))
      ) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        found.push({
          file,
          line,
          kind: "hands-back",
          said: said.replace(SPACES, " ").trim().slice(0, SAID_LENGTH),
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

export { handBacks, isProductSource };
