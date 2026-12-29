type MulticallApplet =
  | "daemon"
  | "holder"
  | "pipe"
  | "web"
  | "workflows"
  | "attach"
  | "send"
  | "seat"
  | "seatd";

interface MulticallDispatch {
  readonly applet: MulticallApplet;
  readonly args: readonly string[];
}

const ARGV0_APPLETS: ReadonlyMap<string, MulticallApplet> = new Map([
  ["seatd-daemon", "daemon"],
  ["seatd-holder", "holder"],
  ["seatd-pipe", "pipe"],
  ["seatd-web", "web"],
  ["seatd-workflows", "workflows"],
  ["seatd-attach", "attach"],
  ["seatd-send", "send"],
  ["seat", "seat"],
]);

const SUBCOMMAND_APPLETS: ReadonlyMap<string, MulticallApplet> = new Map([
  ["daemon", "daemon"],
  ["holder", "holder"],
  ["pipe", "pipe"],
  ["web", "web"],
  ["workflows", "workflows"],
]);

/**
 * Resolves which applet of the multi-call `seatd` binary should run:
 * 1. Invoked via a symlink/binary name (`seatd-daemon`, `seatd-holder`, `seatd-pipe`, `seatd-web`,
 *    `seatd-workflows`, `seatd-attach`, `seatd-send`, `seat`): dispatches without consuming `args[0]`, so
 *    commands like `seat daemon` or `seatd-pipe daemon` treat `"daemon"` as their own operand.
 * 2. Otherwise (e.g. `seatd daemon`, `/proc/<pid>/exe pipe --agy`, `seatd holder`, `seatd web`):
 *    checks `args[0]` for a built-in process subcommand (`daemon`, `holder`, `pipe`, `web`, `workflows`),
 *    consuming `args[0]`; everything else runs the `seatd` CLI.
 */
function resolveMulticallDispatch(input: {
  readonly argv0: string;
  readonly args: readonly string[];
}): MulticallDispatch {
  const byName = ARGV0_APPLETS.get(input.argv0.slice(input.argv0.lastIndexOf("/") + 1));
  if (byName !== undefined) {
    return { applet: byName, args: input.args };
  }
  const [first = "", ...rest] = input.args;
  const bySubcommand = SUBCOMMAND_APPLETS.get(first);
  if (bySubcommand !== undefined) {
    return { applet: bySubcommand, args: rest };
  }
  return { applet: "seatd", args: input.args };
}

export type { MulticallApplet, MulticallDispatch };
export { resolveMulticallDispatch };
