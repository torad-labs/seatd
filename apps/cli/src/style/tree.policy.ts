import { glyphsOf } from "./glyphs.policy.ts";
import type { Look } from "./look.policy.ts";
import { toned } from "./paint.policy.ts";
import type { Block, Line } from "./rich-line.types.ts";

/** The lines of the nodes under a parent, each behind the branch that leads to it and the rails of those above. */
function childLines(
  nodes: readonly TreeNode[],
  input: { readonly look: Look; readonly rails: string },
): Block {
  const { tree } = glyphsOf(input.look);
  return nodes.flatMap((node, index) => {
    const isLast = index === nodes.length - 1;
    const { branch: middle, through } = tree;
    let branch = middle;
    let rail = through;
    if (isLast) {
      branch = tree.last;
      rail = tree.none;
    }
    const own: Line = [toned("dim", `${input.rails}${branch}`), ...node.line];
    return [own, ...childLines(node.children, { look: input.look, rails: `${input.rails}${rail}` })];
  });
}

/** One node of a tree: its line, and the nodes under it. */
export interface TreeNode {
  readonly line: Line;
  readonly children: readonly TreeNode[];
}

/** A tree: the root's line, then every node under it, drawn with branches, set in by `indent`. */
export function treeLines(root: TreeNode, input: { readonly look: Look; readonly indent: string }): Block {
  return [
    [input.indent, ...root.line],
    ...childLines(root.children, { look: input.look, rails: input.indent }),
  ];
}
