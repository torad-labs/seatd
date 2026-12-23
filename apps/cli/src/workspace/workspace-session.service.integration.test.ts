import { expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import type { Workspace, WorkspaceSplit } from "@seatd/protocol/workspace.types";
import { RioScreen } from "@seatd/screen-engine";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { createFakeTerminal, until } from "../session/_fake-terminal.ts";
import { startStandInDaemon } from "../session/_stand-in-daemon.ts";
import { standInSocketPath } from "../session/_stand-in-wire.ts";
import { startWorkspaceDaemon } from "./_workspace-daemon.ts";
import { WorkspaceInput, type WorkspaceInputTarget } from "./workspace-input.policy.ts";
import { WorkspacePaneView } from "./workspace-pane.service.ts";
import { runWorkspaceSession } from "./workspace-session.service.ts";

const PREFIX = "\u0001";
const CSI = "\u001b[";
const PANE_COUNT = 3;
const LEFT_PANE = {
  rect: { paneId: "left-pane", seat: "left", x: 0, y: 1, cols: 40, rows: 20 },
  isReadOnly: false,
};
const NEXT_REVISION = 3;
const GROWN_RATIO = 0.55;
interface ChordState {
  shouldComplete: boolean;
  hasCompleted: boolean;
}
const ENVIRONMENT: CliEnvironment = {
  cwd: "/tmp",
  env: {},
  isStdinTty: true,
  readStdin: async () => "",
  output: { out: () => undefined, err: () => undefined },
};
const SURVIVING: WorkspaceSplit = {
  kind: "split",
  id: "surviving-split",
  axis: "horizontal",
  ratio: 0.5,
  first: { kind: "pane", id: "right-pane", seat: "right" },
  second: { kind: "pane", id: "third-pane", seat: "third" },
};

function nestedWorkspace(workspace: Workspace): Workspace {
  return {
    ...workspace,
    windows: [
      {
        id: "window",
        name: "main",
        root: {
          kind: "split",
          id: "outer-split",
          axis: "horizontal",
          ratio: 0.5,
          first: { kind: "pane", id: "left-pane", seat: "left" },
          second: SURVIVING,
        },
      },
    ],
  };
}

test("a local pane removal remains adopted when an older refresh resumes after status replies", async () => {
  using daemon = startWorkspaceDaemon();
  using screen = new RioScreen({ cols: 80, rows: 24 });
  const tty = createFakeTerminal({
    onOutput: (bytes: string) => screen.feed(new TextEncoder().encode(bytes)),
  });
  daemon.state.shouldHoldStatuses = true;
  const ended = runWorkspaceSession({
    workspace: daemon.workspace,
    client: await daemon.open(),
    tty,
    prefix: PREFIX,
    isReadOnly: false,
    environment: ENVIRONMENT,
    open: () => daemon.open(),
  });
  try {
    await until(
      () => screen.frame().includes("left ready") && screen.frame().includes("right ready"),
      "both panes",
    );
    await until(() => daemon.heldStatuses.length === 2, "refresh status continuation gap");
    tty.type(`${PREFIX}xyes\r`);
    await until(() => daemon.workspace.revision > 1, "successful local pane removal");
    // These replies retain request order. The mutation can still adopt its snapshot before
    // the older refresh completes the additional Promise.all/await continuation.
    daemon.releaseStatuses();
    await until(
      () => screen.frame().includes("> right") && !screen.frame().includes("left ready"),
      "latest pane view",
    );
    tty.type("after-removal");
    await until(
      () => daemon.writes.some((write) => write.text === "after-removal"),
      "post-refresh keyboard target",
    );
    expect(daemon.writes.at(-1)).toEqual({ seat: "right", text: "after-removal" });
    expect(screen.frame()).not.toContain("left ready");
  } finally {
    tty.signal();
    await ended;
  }
});

test("a refused viewport size is visible and cannot acknowledge the pane as input-ready", async () => {
  const daemon = startStandInDaemon(standInSocketPath(), {
    answerResize: () => ({ ok: false, error: "UNKNOWN_SEAT", reason: "seat vanished" }),
  });
  try {
    const tokenLength = 64;
    const client = await createSeatdClient({ socketPath: daemon.socketPath, token: "a".repeat(tokenLength) });
    if (!client.ok) {
      throw new Error(client.error.reason);
    }
    using pane = new WorkspacePaneView({
      ...LEFT_PANE,
      open: () => Promise.resolve(client.value),
      changed: () => Promise.resolve(),
    });
    pane.start();
    await until(() => pane.error !== undefined, "refused viewport size");
    expect(pane.error).toBe("UNKNOWN_SEAT: seat vanished");
    pane.markDrained(pane.paintGeneration);
    expect(pane.target().isReady).toBe(false);
  } finally {
    daemon.stop();
  }
});

test("a refused pane write displays the error and blocks subsequent input", async () => {
  using daemon = startWorkspaceDaemon();
  const rendered: Array<string | undefined> = [];
  const changed = (): Promise<void> => {
    rendered.push(pane.error);
    return Promise.resolve();
  };
  using pane = new WorkspacePaneView({ ...LEFT_PANE, open: () => daemon.open(), changed });
  pane.start();
  await until(() => rendered.length > 0 && pane.error === undefined, "initial pane paint");
  pane.markDrained(pane.paintGeneration);
  const target = pane.target();
  await pane.write(new TextEncoder().encode("A".repeat(MAX_FRAME_BYTES)), target);
  expect(rendered.at(-1)).toStartWith("MALFORMED: request too large:");
  await pane.write(new TextEncoder().encode("no longer safe"), target);
  expect(daemon.writes).toEqual([]);
});

test("captured paste and queued keys expire on reconnect and on replacement with equal pane and epoch", async () => {
  using daemon = startWorkspaceDaemon();
  let paints = 0;
  const changed = (): Promise<void> => {
    paints += 1;
    return Promise.resolve();
  };
  using original = new WorkspacePaneView({ ...LEFT_PANE, open: () => daemon.open(), changed });
  original.start();
  await until(() => paints > 0 && original.error === undefined, "initial pane paint");
  original.markDrained(original.paintGeneration);
  const captured = original.target();
  let current = original;
  const writes: Promise<void>[] = [];
  const input = new WorkspaceInput({
    prefix: PREFIX,
    snapshot: () => ({ focused: current.target(), panes: [current.target()] }),
    send: (target: WorkspaceInputTarget | undefined, bytes: Uint8Array): void => {
      if (target !== undefined) {
        writes.push(current.write(bytes, target));
      }
    },
    action: () => "continue",
    focus: () => undefined,
  });
  input.accept(new TextEncoder().encode(`${CSI}200~before`));
  await until(() => daemon.writes.some((write) => write.text === "before"), "original paste input");
  original.isReady = false;
  const queued = original.write(new TextEncoder().encode("queued-before-reconnect"), captured);
  daemon.drop("left");
  await until(() => original.epoch !== captured.epoch, "observer reconnect invalidation");
  await queued;
  const beforeReconnect = paints;
  await until(() => paints > beforeReconnect && original.error === undefined, "reconnected observer");
  original.markDrained(original.paintGeneration);
  await original.write(new TextEncoder().encode("stale-after-reconnect"), captured);
  original[Symbol.dispose]();
  using replacement = new WorkspacePaneView({ ...LEFT_PANE, open: () => daemon.open(), changed });
  const beforeReplacement = paints;
  replacement.start();
  await until(() => paints > beforeReplacement && replacement.error === undefined, "restored pane observer");
  expect(replacement.target().epoch).toBe(captured.epoch);
  expect(replacement.target().lifetime).not.toBe(captured.lifetime);
  current = replacement;
  input.accept(new TextEncoder().encode(`stale-paste-tail${CSI}201~fresh`));
  replacement.markDrained(replacement.paintGeneration);
  await Promise.all(writes);
  await until(
    () => daemon.writes.some((write) => write.text === "fresh"),
    "replacement receipt and fresh input",
  );
  expect(daemon.writes.map((write) => write.text)).toEqual(["before", "fresh"]);
});

test("ending a viewer while status is pending prevents a newer snapshot from reopening observers", async () => {
  using daemon = startWorkspaceDaemon();
  const { workspace } = daemon;
  const tty = createFakeTerminal();
  daemon.workspace = { ...workspace, revision: workspace.revision + 1, name: "newer" };
  daemon.state.shouldHoldStatuses = true;
  const ended = runWorkspaceSession({
    workspace,
    client: await daemon.open(),
    tty,
    prefix: PREFIX,
    isReadOnly: false,
    environment: ENVIRONMENT,
    open: () => daemon.open(),
  });
  try {
    await until(() => daemon.heldStatuses.length === 2, "pending refresh after receiving newer metadata");
    const attaches = daemon.requests.filter((request) => request.verb === "attach").length;
    tty.signal();
    await ended;
    daemon.releaseStatuses();
    // Another real socket round trip gives the ended session's continuations time to settle.
    const probe = await daemon.open();
    await probe.workspaceGet(workspace.id);
    probe.close();
    expect(daemon.requests.filter((request) => request.verb === "attach")).toHaveLength(attaches);
    expect(tty.isRaw).toBe(false);
    expect(tty.isListening).toBe(false);
  } finally {
    tty.signal();
    await ended;
  }
});

test("a pane-relative chord begun before metadata removal cannot resize its replacement with a fresh revision", async () => {
  using daemon = startWorkspaceDaemon();
  const workspace = nestedWorkspace(daemon.workspace);
  daemon.workspace = {
    ...workspace,
    revision: 2,
    windows: [{ id: "window", name: "main", root: SURVIVING }],
  };
  daemon.state.shouldHoldStatuses = true;
  using screen = new RioScreen({ cols: 80, rows: 24 });
  const state: ChordState = { shouldComplete: false, hasCompleted: false };
  const tty = createFakeTerminal({
    onOutput: (bytes: string): void => {
      screen.feed(new TextEncoder().encode(bytes));
      if (
        state.shouldComplete &&
        screen.frame().includes("> right") &&
        !screen.frame().includes("left ready")
      ) {
        state.shouldComplete = false;
        state.hasCompleted = true;
        tty.type("L");
      }
    },
  });
  const ended = runWorkspaceSession({
    workspace,
    client: await daemon.open(),
    tty,
    prefix: PREFIX,
    isReadOnly: false,
    environment: ENVIRONMENT,
    open: () => daemon.open(),
  });
  try {
    await until(() => screen.frame().includes("left ready"), "original pane receipt");
    await until(() => daemon.heldStatuses.length === PANE_COUNT, "new public metadata held before adoption");
    tty.type(PREFIX);
    state.shouldComplete = true;
    daemon.releaseStatuses();
    await until(() => state.hasCompleted, "second chord byte at replacement paint");
    const probe = await daemon.open();
    await probe.workspaceGet(workspace.id);
    probe.close();
    expect(daemon.requests.filter((request) => request.verb === "workspaceEdit")).toEqual([]);
    expect(daemon.workspace.revision).toBe(2);
    expect(daemon.workspace.windows[0]?.root).toEqual(SURVIVING);
    expect(daemon.writes).toEqual([]);
    tty.type(`${PREFIX}L`);
    await until(() => daemon.workspace.revision === NEXT_REVISION, "independent current-pane resize");
    const root = daemon.workspace.windows[0]?.root;
    expect(root?.kind === "split" && root.ratio).toBe(GROWN_RATIO);
    tty.type(`${PREFIX}d`);
    await ended;
  } finally {
    tty.signal();
    await ended;
  }
});
