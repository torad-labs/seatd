import { createSeatdClient } from "@seatd/client/seatd-client";
import { readCaptureResult } from "@seatd/protocol/verb-capture";
import { readAttachAck } from "@seatd/protocol/verb-results-streams";
import type { Workspace } from "@seatd/protocol/workspace.types";
import { RioScreen } from "@seatd/screen-engine";
import type { Cleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { type HolderActivityRig, holderActivityRig, until } from "./_holder-activity-rig.ts";

const CONTROL_SIZE = { cols: 100, rows: 30 };
const WATCH_SIZE = { cols: 20, rows: 12 };
const RESIZED_SIZE = { cols: 45, rows: 18 };
const CAPTURE_LINES = 100;
const SCRIPT =
  "stty -echo; printf 'READY\\r\\n'; while IFS= read -r text; do if [ \"$text\" = BOTTOM_PAINT ]; then printf '\\033[999;1H'; fi; printf 'GOT:%s\\r\\n' \"$text\"; done";
interface NativePtyViewer {
  readonly child: Bun.Subprocess;
  readonly screen: RioScreen;
}
interface NativePtyPair {
  readonly rig: HolderActivityRig;
  readonly workspace: Workspace;
  readonly control: NativePtyViewer;
  readonly watch: NativePtyViewer;
  readonly pids: ReadonlyMap<string, number>;
  capture(seat: string): Promise<string>;
}

/** Source CLI processes on real local PTYs, continuously read like an operator's terminal. */
function ptyViewer(input: {
  readonly rig: HolderActivityRig;
  readonly workspace: Workspace;
  readonly cleanups: Cleanups;
  readonly isReadOnly: boolean;
}): NativePtyViewer {
  let size = CONTROL_SIZE;
  const argv = [
    process.execPath,
    `${import.meta.dir}/../../cli/src/cli/seatd-entry.ts`,
    "--root",
    `${input.rig.home}/state`,
    "workspace",
    "attach",
    input.workspace.id,
    "--pane",
    "left",
  ];
  if (input.isReadOnly) {
    size = WATCH_SIZE;
    argv.push("--read-only");
  }
  const screen = new RioScreen(size);
  const child = Bun.spawn(argv, {
    env: Object.fromEntries([
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
      ["TERM", "xterm-256color"],
    ]),
    terminal: {
      ...size,
      data: (_terminal: Bun.Terminal, bytes: Uint8Array): void => {
        screen.feed(bytes);
      },
    },
  });
  input.cleanups.add(async () => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
    await child.exited;
    child.terminal?.close();
    screen[Symbol.dispose]();
  });
  return { child, screen };
}

async function pairedWorkspace(rig: HolderActivityRig): Promise<Workspace> {
  let { workspace } = unwrap(
    await rig.host.workspaceCreate({ name: "native-reconnect", seat: "left", windowName: "main" }),
  );
  const paneId = workspace.windows[0]?.root.id;
  if (paneId === undefined) {
    throw new Error("missing initial pane");
  }
  ({ workspace } = unwrap(
    await rig.host.workspaceEdit({
      workspaceId: workspace.id,
      expectedRevision: workspace.revision,
      edit: { kind: "splitPane", paneId, seat: "right", axis: "horizontal", ratio: 0.5 },
    }),
  ));
  return unwrap(
    await rig.host.workspaceEdit({
      workspaceId: workspace.id,
      expectedRevision: workspace.revision,
      edit: { kind: "saveLayout", name: "Paired" },
    }),
  ).workspace;
}

async function nativePtyPair(cleanups: Cleanups): Promise<NativePtyPair> {
  const rig = await holderActivityRig();
  cleanups.add(() => rig.close());
  const pids = new Map<string, number>();
  for (const seat of ["left", "right"]) {
    const started = unwrap(
      await rig.host.start({
        seat,
        provider: "/bin/bash",
        argv: ["/bin/bash", "--noprofile", "--norc", "-c", SCRIPT],
        workDir: `${rig.home}/work`,
      }),
    );
    pids.set(seat, started.pid);
  }
  const workspace = await pairedWorkspace(rig);
  return {
    rig,
    workspace,
    pids,
    control: ptyViewer({ rig, workspace, cleanups, isReadOnly: false }),
    watch: ptyViewer({ rig, workspace, cleanups, isReadOnly: true }),
    capture: async (seat: string): Promise<string> =>
      unwrap(
        await rig.host.call("capture", { args: { seat, lines: CAPTURE_LINES }, read: readCaptureResult }),
      ).text,
  };
}

async function resizeAndRestore(pair: NativePtyPair): Promise<Workspace> {
  pair.control.screen.resize(RESIZED_SIZE.cols, RESIZED_SIZE.rows);
  pair.control.child.terminal?.resize(RESIZED_SIZE.cols, RESIZED_SIZE.rows);
  pair.control.child.kill("SIGWINCH");
  let current = pair.workspace;
  for (const edit of [
    { kind: "newWindow", name: "Logs", seat: "right" },
    { kind: "restoreLayout", name: "Paired" },
  ] as const) {
    current = unwrap(
      await pair.rig.host.workspaceEdit({
        workspaceId: current.id,
        expectedRevision: current.revision,
        edit,
      }),
    ).workspace;
  }
  return current;
}

/** A distinct program response must reach both physical PTYs on the current daemon. */
async function nativeReceipt(pair: NativePtyPair, marker: string): Promise<void> {
  unwrap(await pair.rig.host.write({ seat: "right", bytes: `${marker}\n` }));
  await until(
    async () =>
      [pair.control, pair.watch].every((view) => view.screen.frame().includes(`GOT:${marker}`)) || undefined,
    `both native viewers receive ${marker}`,
  );
}

/** Watch reports the program's canonical grid without participating in its sizing. */
async function canonicalPtyGrid(
  pair: NativePtyPair,
): Promise<{ readonly cols: number; readonly rows: number }> {
  const root = `${pair.rig.home}/state`;
  const observer = unwrap(
    await createSeatdClient({
      socketPath: `${root}/seatd.sock`,
      token: (await Bun.file(`${root}/host.token`).text()).trim(),
    }),
  );
  try {
    const ack = unwrap(
      await observer.call("watch", {
        args: { seat: "right", viewport: CONTROL_SIZE },
        read: readAttachAck,
      }),
    );
    if (ack.viewport === undefined) {
      throw new Error("missing observer geometry acknowledgement");
    }
    return { cols: ack.viewport.canonicalCols, rows: ack.viewport.canonicalRows };
  } finally {
    observer.close();
  }
}

export { canonicalPtyGrid, nativePtyPair, nativeReceipt, resizeAndRestore };
