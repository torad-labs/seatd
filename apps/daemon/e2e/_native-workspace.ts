import { readAttachAck } from "@seatd/protocol/verb-results-streams";
import type { Workspace } from "@seatd/protocol/workspace.types";
import { RioScreen } from "@seatd/screen-engine";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import type { CliEnvironment } from "../../cli/src/cli/cli-environment.types.ts";
import { createFakeTerminal, type FakeTerminal } from "../../cli/src/session/_fake-terminal.ts";
import { runWorkspaceCli } from "../../cli/src/workspace/workspace-cli.service.ts";
import { runWorkspaceSession } from "../../cli/src/workspace/workspace-session.service.ts";
import type { Cleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  createRecording,
  type Recording,
  recordingLauncher,
  scriptOf,
  unwrap,
} from "./_harness.ts";

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const PREFIX = "\u0001";
const CSI = "\u001b[";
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
        /* Captured by command tests where needed. */
      },
    },
    readStdin: async (): Promise<string> => "",
  };
}
async function workspaceFor(daemon: BootedDaemon): Promise<Workspace> {
  const { workspace } = unwrap(
    await daemon.host.workspaceCreate({ name: "native", seat: "left", windowName: "main" }),
  );
  const paneId = workspace.windows[0]?.root.id;
  if (paneId === undefined) {
    throw new Error("missing first pane");
  }
  const result = unwrap(
    await daemon.host.workspaceEdit({
      workspaceId: workspace.id,
      expectedRevision: workspace.revision,
      edit: { kind: "splitPane", paneId, seat: "right", axis: "horizontal", ratio: 0.5 },
    }),
  );
  return result.workspace;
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
function viewer(input: NativeViewerOptions): Promise<{
  readonly tty: FakeTerminal;
  readonly screen: RioScreen;
  readonly ended: Promise<void>;
}> {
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
  return Promise.resolve({ tty, screen, ended });
}
async function screenText(daemon: BootedDaemon, seat: string): Promise<string> {
  const result = unwrap(await daemon.host.readScreen(seat));
  if (!("frame" in result)) {
    throw new Error("unexpected unchanged screen");
  }
  return result.frame;
}

async function canonicalGrid(daemon: BootedDaemon, seat: string): Promise<{ cols: number; rows: number }> {
  const client = await daemon.connect(daemon.hostToken);
  try {
    const ack = unwrap(
      await client.call("watch", {
        args: { seat, viewport: { cols: 80, rows: 24 } },
        read: readAttachAck,
      }),
    );
    if (ack.viewport === undefined) {
      throw new Error("missing observer geometry acknowledgement");
    }
    return { cols: ack.viewport.canonicalCols, rows: ack.viewport.canonicalRows };
  } finally {
    client.close();
  }
}

export { CSI, canonicalGrid, environment, PREFIX, realPair, recordedPair, screenText, viewer, workspaceFor };
