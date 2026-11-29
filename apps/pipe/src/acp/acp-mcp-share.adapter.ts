import { BUILT_IN_SHARE, parseMcpShare } from "./acp-mcp-share.policy.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";

/*
 * Reads the MCP share a `seatd-pipe --acp` launch holds `agy`'s tool budget to (`acp-mcp-share.policy.ts`): the
 * built-in share for `agy`, laid under the file `--acp-mcp-share` names. Read once per launch, so an edit takes
 * effect in the next session Desktop starts. A missing or broken file is logged and changes nothing, and so is one
 * its resolver refuses (with `--agy-reads=off`, a file in `agy`'s tree, or one a link leads into it).
 */

async function textOf(path: string | undefined): Promise<string | undefined> {
  if (path === undefined) {
    return undefined;
  }
  try {
    return await Bun.file(path).text();
  } catch {
    return undefined;
  }
}

/** The share for this launch, or undefined for an ACP agent that is not `agy` and was given no share file. */
async function readMcpShare(options: {
  readonly path: string | undefined;
  readonly isDefaultAgy: boolean;
  log(line: string): void;
  resolve(path: string): Promise<string | undefined>;
}): Promise<McpShare | undefined> {
  if (options.path === undefined) {
    if (options.isDefaultAgy) {
      return BUILT_IN_SHARE;
    }
    return undefined;
  }
  const real = await options.resolve(options.path);
  const text = await textOf(real);
  if (text === undefined) {
    options.log(`seatd-pipe: MCP share file ${options.path} could not be read; the built-in share is used`);
    return BUILT_IN_SHARE;
  }
  const parsed = parseMcpShare(text);
  for (const warning of parsed.warnings) {
    options.log(`seatd-pipe: MCP share ${options.path}: ${warning}`);
  }
  return parsed.share;
}

export { readMcpShare };
