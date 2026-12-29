import type { SeatdClient } from "@seatd/client/seatd-client";
import { readAttachAck } from "@seatd/protocol/verb-results-streams";
import type { Workspace } from "@seatd/protocol/workspace.types";
import { RioScreen } from "@seatd/screen-engine";
import { CSI } from "@seatd/screen-engine/terminal-style";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import type { CliEnvironment } from "../../cli/src/cli/cli-environment.types.ts";
import { createFakeTerminal, type FakeTerminal } from "../../cli/src/session/_fake-terminal.ts";
import { runWorkspaceCli } from "../../cli/src/workspace/workspace-cli.service.ts";
import { runWorkspaceSession } from "../../cli/src/workspace/workspace-session.service.ts";
import type { Cleanups } from "./_cleanups.ts";
import { type BootedDaemon, recordingLauncher, scriptOf, unwrap } from "./_harness.ts";
import { createRecording, type Recording } from "./_recorded-process.ts";

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const PREFIX = "\u0001";
const MODE_SCRIPT = ["?1h", "?2004h", "?1000h", "?1006h"].map((mode) => `printf '\\033[${mode}';`).join(" ");
const LEFT = `printf '\\033[31mLEFT界\\033[0m'; ${MODE_SCRIPT} while IFS= read -r text; do printf '\\r\\nL:%s' "$text"; done`;
function environment(daemon: BootedDaemon): CliEnvironment {
  return {
    cwd: daemon.home.rootDir,
    env: Object.fromEntries([
      ["SEATD_ROOT", daemon.home.rootDir],
      ["SEATD_SEAT_TOKEN", daemon.hostToken],
    ]),
    isStdinTty: true,
    output: {
      out: (): void => {
        /* View bytes go to the explicit terminal. */
      },
      err: (): void => {
        /* A command that fails says so by its exit code. */
      },
    },
    readStdin: async (): Promise<string> => "",
  };
}
/** A workspace of one window, split between the seats `left` and `right`. */
async function splitWorkspace(host: SeatdClient, name: string): Promise<Workspace> {
  const { workspace } = unwrap(await host.workspaceCreate({ name, seat: "left", windowName: "main" }));
  const paneId = workspace.windows[0]?.root.id;
  if (paneId === undefined) {
    throw new Error("missing first pane");
  }
  const result = unwrap(
    await host.workspaceEdit({
      workspaceId: workspace.id,
      expectedRevision: workspace.revision,
      edit: { kind: "splitPane", paneId, seat: "right", axis: "horizontal", ratio: 0.5 },
    }),
  );
  return result.workspace;
}
function workspaceFor(daemon: BootedDaemon): Promise<Workspace> {
  return splitWorkspace(daemon.host, "native");
}
async function realPair(cleanups: Cleanups): Promise<BootedDaemon> {
  const daemon = await cleanups.startDaemon({ launcher: () => createBunTerminalAdapter() });
  unwrap(
    await daemon.host.start({
      seat: "left",
      provider: "/bin/bash",
      argv: ["/bin/bash", "-c", LEFT],
      workDir: daemon.home.rootDir,
    }),
  );
  unwrap(await daemon.host.start({ seat: "right", provider: "/bin/cat", workDir: daemon.home.rootDir }));
  unwrap(await daemon.host.write({ seat: "right", bytes: "RIGHT\n" }));
  return daemon;
}
async function recordedPair(
  cleanups: Cleanups,
  shouldBracketPaste = true,
): Promise<{ readonly daemon: BootedDaemon; readonly recording: Recording }> {
  const recording = createRecording();
  let pasteMode = "?2004l";
  if (shouldBracketPaste) {
    pasteMode = "?2004h";
  }
  const modes = ["?1000h", "?1006h", pasteMode].map((mode) => CSI + mode).join("");
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf([`${modes}ready`, "ready"]) }),
  });
  unwrap(await daemon.host.spawn({ seat: "left", provider: "/bin/bash" }));
  unwrap(await daemon.host.spawn({ seat: "right", provider: "/bin/cat" }));
  unwrap(await daemon.host.write({ seat: "left", bytes: "seed" }));
  unwrap(await daemon.host.write({ seat: "right", bytes: "seed" }));
  return { daemon, recording };
}
interface NativeViewerOptions {
  readonly daemon: BootedDaemon;
  readonly workspace: Workspace;
  readonly cleanups: Cleanups;
  readonly isReadOnly?: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly prefix?: string;
  readonly shouldUseCli?: boolean;
}
async function runViewer(input: NativeViewerOptions, tty: FakeTerminal): Promise<void> {
  const context = environment(input.daemon);
  const variables = { ...context.env };
  variables.SEATD_ATTACH_PREFIX = input.prefix;
  const env = { ...context, env: variables };
  if (input.shouldUseCli === true) {
    const argv = ["workspace", "attach", input.workspace.id];
    if (input.isReadOnly === true) {
      argv.push("--read-only");
    }
    const result = await runWorkspaceCli({ argv, environment: env, tty });
    if (result.exitCode !== 0) {
      throw new Error(`native workspace CLI exited ${result.exitCode}`);
    }
    return;
  }
  await runWorkspaceSession({
    workspace: input.workspace,
    client: await input.daemon.connect(input.daemon.hostToken),
    tty,
    environment: env,
    prefix: input.prefix ?? PREFIX,
    isReadOnly: input.isReadOnly ?? false,
    open: () => input.daemon.connect(input.daemon.hostToken),
  });
}
function viewer(input: NativeViewerOptions): {
  readonly tty: FakeTerminal;
  readonly screen: RioScreen;
  readonly ended: Promise<void>;
} {
  const cols = input.cols ?? DEFAULT_COLS;
  const rows = input.rows ?? DEFAULT_ROWS;
  const screen = new RioScreen({ cols, rows });
  const tty = createFakeTerminal({
    size: { cols, rows },
    onOutput: (bytes: string): void => {
      screen.feed(new TextEncoder().encode(bytes));
    },
  });
  const ended = runViewer(input, tty);
  input.cleanups.add(async () => {
    tty.catchUp();
    tty.completeOutput();
    tty.signal();
    await ended;
    screen[Symbol.dispose]();
  });
  return { tty, screen, ended };
}
async function screenText(daemon: BootedDaemon, seat: string): Promise<string> {
  const result = unwrap(await daemon.host.readScreen(seat));
  if (!("frame" in result)) {
    throw new Error("unexpected unchanged screen");
  }
  return result.frame;
}

/** The seat's canonical grid, as the daemon tells a client that begins to watch it on a viewport of its own. */
async function watchedGrid(
  client: SeatdClient,
  seat: string,
  viewport: { readonly cols: number; readonly rows: number },
): Promise<{ readonly cols: number; readonly rows: number }> {
  const ack = unwrap(await client.call("watch", { args: { seat, viewport }, read: readAttachAck }));
  if (ack.viewport === undefined) {
    throw new Error("missing observer geometry acknowledgement");
  }
  return { cols: ack.viewport.canonicalCols, rows: ack.viewport.canonicalRows };
}

async function canonicalGrid(
  daemon: BootedDaemon,
  seat: string,
): Promise<{ readonly cols: number; readonly rows: number }> {
  const client = await daemon.connect(daemon.hostToken);
  try {
    return await watchedGrid(client, seat, { cols: DEFAULT_COLS, rows: DEFAULT_ROWS });
  } finally {
    client.close();
  }
}

export {
  canonicalGrid,
  environment,
  PREFIX,
  realPair,
  recordedPair,
  screenText,
  splitWorkspace,
  viewer,
  watchedGrid,
  workspaceFor,
};
