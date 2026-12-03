import { describeError } from "./acp-error.policy.ts";
import { EMPTY_SHARE, parseMcpShare } from "./acp-mcp-share.policy.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";

/*
 * Reads the person's MCP share for a `seatd-pipe --acp` launch (`acp-mcp-share.policy.ts`) from the file
 * `--acp-mcp-share` names. Read once per launch, so an edit takes effect in the next session Desktop starts. A
 * missing or broken file is logged and changes nothing, and so is one its resolver refuses (with `--agy-reads=off`,
 * a file in `agy`'s tree, or one a link leads into it).
 */

type ShareRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string };

async function textOf(path: string | undefined): Promise<ShareRead> {
  if (path === undefined) {
    return { ok: false, reason: "path could not be resolved" };
  }
  try {
    return { ok: true, text: await Bun.file(path).text() };
  } catch (error: unknown) {
    return { ok: false, reason: describeError(error) };
  }
}

/** The share for this launch: what the file `--acp-mcp-share` names says, or nothing off and nothing routed. */
async function readMcpShare(options: {
  readonly path: string | undefined;
  log(line: string): void;
  resolve(path: string): Promise<string | undefined>;
}): Promise<McpShare> {
  if (options.path === undefined) {
    return EMPTY_SHARE;
  }
  const real = await options.resolve(options.path);
  const read = await textOf(real);
  if (!read.ok) {
    options.log(
      `seatd-pipe: MCP share file ${options.path} could not be read (${read.reason}) and is ignored`,
    );
    return EMPTY_SHARE;
  }
  const parsed = parseMcpShare(read.text);
  for (const warning of parsed.warnings) {
    options.log(`seatd-pipe: MCP share ${options.path}: ${warning}`);
  }
  return parsed.share;
}

export { readMcpShare };
