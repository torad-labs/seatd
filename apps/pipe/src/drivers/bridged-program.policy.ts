import type { SelfCommand } from "@seatd/pipe-plan/local-plan";

/*
 * Agents with a wire of their own that the launcher already speaks for Claude Desktop. A workflow or a script gets the
 * same bridge, so an agent behaves the same wherever it runs. The bridge of `agy` tells its adapter what it did and saw
 * as a record of its own; that of `codex` says it as Claude Code's stream.
 */

/** Each agent's bridge flag, the flag that names the agent's own program, and what else the bridge is told. */
const BRIDGES = {
  agy: { bridge: "--agy", program: "--agy-bin", options: ["--agy-wire=record"] },
  codex: { bridge: "--codex", program: "--codex-bin", options: [] },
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

function kindOf(spec: unknown): unknown {
  if (typeof spec === "object" && spec !== null && "kind" in spec) {
    return spec.kind;
  }
  return spec;
}

/** Whether an adapter, in any way a launch may name it, reads the program over ACP: alone, or inside an agent turn. */
function readsAcp(adapter: unknown): boolean {
  if (adapter === "acp" || adapter === "pipe-agent:acp") {
    return true;
  }
  return (
    typeof adapter === "object" &&
    adapter !== null &&
    "kind" in adapter &&
    adapter.kind === "agent-turn" &&
    "inner" in adapter &&
    readsAcp(adapter.inner)
  );
}

/** Whether a translator, in any way a launch may name it, speaks for Claude Desktop: by name, as an object, or in a stack. */
function speaksForDesktop(translator: unknown): boolean {
  if (Array.isArray(translator)) {
    return translator.some(speaksForDesktop);
  }
  return kindOf(translator) === "desktop";
}

/**
 * The bridge a launch uses in place of the ACP adapter: the Desktop translator was asked to speak for a program that
 * has a bridge of its own here, read over ACP. ACP reports no subprocesses, so over it Claude Desktop could not stop
 * a subagent, see its state or its transcript, or be told that it ended; the bridge reports all of them. Any other
 * launch keeps the adapter it asked for: another program read over ACP for Claude Desktop, and an ACP launch of the
 * same program under another translator.
 */
function nativeBridgeOf(launch: {
  readonly adapter: unknown;
  readonly translator: unknown;
  readonly command: string;
}): Bridged | undefined {
  const program = launch.command.split("/").at(-1);
  if (readsAcp(launch.adapter) && speaksForDesktop(launch.translator) && isBridged(program)) {
    return program;
  }
  return undefined;
}

/** Whether what an adapter reads is Claude Code's stream, which is also what Claude Desktop speaks. */
function readsClaudeStream(adapter: unknown): boolean {
  return adapter === "claude-stream" || adapter === "codex";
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
  const { bridge, program: named, options } = BRIDGES[adapter];
  return [
    self.path,
    ...self.leadingArgs,
    bridge,
    `${named}=${program.path}`,
    ...options,
    ...(program.flags ?? []),
    BRIDGE_ENDS,
    ...WIRE,
    ...program.args,
  ];
}

export { bridgedCommand, isBridged, nativeBridgeOf, readsClaudeStream };
