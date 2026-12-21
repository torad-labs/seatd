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

const ARGV0_APPLETS: Readonly<Record<string, MulticallApplet>> = {
  "seatd-daemon": "daemon",
  "seatd-holder": "holder",
  "seatd-pipe": "pipe",
  "seatd-web": "web",
  "seatd-workflows": "workflows",
  "seatd-attach": "attach",
  "seatd-send": "send",
  seat: "seat",
};

const SUBCOMMAND_APPLETS: Readonly<Record<string, MulticallApplet>> = {
  daemon: "daemon",
  holder: "holder",
  pipe: "pipe",
  web: "web",
  workflows: "workflows",
};

const TRAILING_SEPARATORS = /[/\\]+$/u;

function basenameOf(argv0: string): string {
  const trimmed = argv0.replace(TRAILING_SEPARATORS, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = trimmed.slice(slash + 1);
  if (base.endsWith(".exe")) {
    return base.slice(0, -".exe".length);
  }
  return base;
}

/**
 * Resolves which applet of the multi-call `seatd` binary should run:
 * 1. Invoked via a symlink/binary name (`seatd-daemon`, `seatd-holder`, `seatd-pipe`, `seatd-web`,
 *    `seatd-workflows`, `seatd-attach`, `seatd-send`, `seat`): dispatches without consuming `args[0]`, so
 *    commands like `seat daemon` or `seatd-pipe daemon` treat `"daemon"` as their own operand.
 * 2. Otherwise (e.g. `seatd daemon`, `/proc/<pid>/exe pipe --acp`, `seatd holder`, `seatd web`):
 *    checks `args[0]` for a built-in process subcommand (`daemon`, `holder`, `pipe`, `web`, `workflows`),
 *    consuming `args[0]`; everything else runs the `seatd` CLI.
 */
function resolveMulticallDispatch(input: {
  readonly argv0: string;
  readonly args: readonly string[];
}): MulticallDispatch {
  const name = basenameOf(input.argv0);
  if (Object.hasOwn(ARGV0_APPLETS, name)) {
    const byName = ARGV0_APPLETS[name];
    if (byName !== undefined) {
      return { applet: byName, args: input.args };
    }
  }
  const [first, ...rest] = input.args;
  if (first !== undefined && Object.hasOwn(SUBCOMMAND_APPLETS, first)) {
    const bySubcommand = SUBCOMMAND_APPLETS[first];
    if (bySubcommand !== undefined) {
      return { applet: bySubcommand, args: rest };
    }
  }
  return { applet: "seatd", args: input.args };
}

export type { MulticallApplet, MulticallDispatch };
export { resolveMulticallDispatch };
