import type { SelfCommand } from "@seatd/pipe-plan/local-plan";

/*
 * Agents with a wire of their own that the launcher already speaks for Claude Desktop. A workflow or a script gets the
 * same bridge, so an agent behaves the same wherever it runs, and what it says comes as Claude Code's stream.
 */

/** Each agent's bridge flag, and the flag that names the agent's own program. */
const BRIDGES = {
  agy: { bridge: "--acp", program: "--agy-bin" },
  codex: { bridge: "--codex", program: "--codex-bin" },
} as const;
const WIRE = [
  "--input-format=stream-json",
  "--output-format=stream-json",
  "--verbose",
  "--permission-prompt-tool=stdio",
];

type Bridged = keyof typeof BRIDGES;

function isBridged(adapter: unknown): adapter is Bridged {
  return typeof adapter === "string" && Object.hasOwn(BRIDGES, adapter);
}

/** Whether what an adapter reads is Claude Code's stream, which is also what Claude Desktop speaks. */
function readsClaudeStream(adapter: unknown): boolean {
  return adapter === "claude-stream" || isBridged(adapter);
}

/** Where the bridge's own flags end. What follows is as Claude Desktop would give it to `claude`. */
const BRIDGE_ENDS = "--stands-in-for=claude";

/**
 * The command that runs `program` behind its bridge. `flags` are the launcher's own options for bridges. The program's
 * arguments come last, so they win over the ones given here, and none of them can choose what the bridge does.
 */
function bridgedCommand(
  adapter: Bridged,
  self: SelfCommand,
  program: { readonly path: string; readonly args: readonly string[]; readonly flags?: readonly string[] },
): string[] {
  const { bridge, program: named } = BRIDGES[adapter];
  return [
    self.path,
    ...self.leadingArgs,
    bridge,
    `${named}=${program.path}`,
    ...(program.flags ?? []),
    BRIDGE_ENDS,
    ...WIRE,
    ...program.args,
  ];
}

export { bridgedCommand, isBridged, readsClaudeStream };
