import { expect, test } from "bun:test";
import { RioScreen } from "@seatd/screen-engine";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { createFakeTerminal, type FakeTerminal, until } from "../session/_fake-terminal.ts";
import { startWorkspaceDaemon } from "./_workspace-daemon.ts";
import { runWorkspaceSession } from "./workspace-session.service.ts";

/** What the daemon lists when it offers its scoped activity stream. */
const STREAM = "subscribe-events";
const PREFIX = "\u0001";
/** Two of the one-second clock's ticks, and some slack: long enough for a polling viewer to read again. */
const QUIET_MS = 2500;
/** These tests wait out clock ticks, and a viewer without the stream never passes them. */
const TIMEOUT_MS = 30_000;
const ENVIRONMENT: CliEnvironment = {
  cwd: "/tmp",
  env: {},
  isStdinTty: true,
  readStdin: async () => "",
  output: { out: () => undefined, err: () => undefined },
};
type WorkspaceDaemon = ReturnType<typeof startWorkspaceDaemon>;
interface Viewer {
  readonly tty: FakeTerminal;
  readonly screen: RioScreen;
  readonly ended: Promise<void>;
}

async function openViewer(daemon: WorkspaceDaemon): Promise<Viewer> {
  const screen = new RioScreen({ cols: 80, rows: 24 });
  const tty = createFakeTerminal({
    onOutput: (bytes: string): void => {
      screen.feed(new TextEncoder().encode(bytes));
    },
  });
  const ended = runWorkspaceSession({
    workspace: daemon.workspace,
    client: await daemon.open(),
    tty,
    prefix: PREFIX,
    isReadOnly: false,
    environment: ENVIRONMENT,
    open: () => daemon.open(),
  });
  return { tty, screen, ended };
}
async function closeViewer(viewer: Viewer): Promise<void> {
  viewer.tty.signal();
  await viewer.ended;
  viewer.screen[Symbol.dispose]();
}
function shows(viewer: Viewer, label: string): boolean {
  return viewer.screen.frame().includes(label);
}
function statusReads(daemon: WorkspaceDaemon): number {
  return daemon.requests.filter((request) => request.verb === "status").length;
}
function streamingDaemon(): WorkspaceDaemon {
  const daemon = startWorkspaceDaemon();
  daemon.capabilities = [STREAM];
  daemon.activities.set("left", "working");
  daemon.activities.set("right", "working");
  return daemon;
}

test(
  "a pane shows the activity the daemon announces, and the viewer stops reading status every second",
  async () => {
    using daemon = streamingDaemon();
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | working") && shows(viewer, "right | working"), "first reads");
      await until(() => daemon.scopedStreams === 1, "the activity stream");
      daemon.publish({ event: "activity", seat: "left", activity: "idle", seq: 1 });
      await until(() => shows(viewer, "left | idle"), "the announced activity");
      const reads = statusReads(daemon);
      await Bun.sleep(QUIET_MS);
      expect(statusReads(daemon)).toBe(reads);
      expect(shows(viewer, "left | idle")).toBe(true);
    } finally {
      await closeViewer(viewer);
    }
    const requests = daemon.requests.length;
    await until(() => daemon.scopedStreams === 0, "the stream closed with the viewer");
    await Bun.sleep(QUIET_MS);
    expect(daemon.requests).toHaveLength(requests);
  },
  TIMEOUT_MS,
);

test(
  "a daemon without the activity stream still has each pane's status read every second",
  async () => {
    using daemon = startWorkspaceDaemon();
    daemon.activities.set("left", "idle");
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | idle") && shows(viewer, "right | unknown"), "status reads");
      const reads = statusReads(daemon);
      daemon.activities.set("right", "waiting");
      await until(() => shows(viewer, "right | waiting"), "the next second's read");
      expect(statusReads(daemon)).toBeGreaterThan(reads);
      expect(daemon.requests.filter((request) => request.verb === "subscribeEvents")).toEqual([]);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "after the daemon reports dropped activity events, the viewer reads every pane's status again",
  async () => {
    using daemon = streamingDaemon();
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | working") && shows(viewer, "right | working"), "first reads");
      await until(() => daemon.scopedStreams === 1, "the activity stream");
      daemon.activities.set("left", "waiting");
      daemon.publish({ event: "diverged", seat: "right", activity: "working", seq: 2 });
      await until(() => shows(viewer, "left | waiting"), "the re-read after the loss");
      expect(shows(viewer, "right | working")).toBe(true);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "an activity event heard while a status read is in flight outlives that read's older answer",
  async () => {
    using daemon = streamingDaemon();
    daemon.state.shouldHoldStatuses = true;
    const viewer = await openViewer(daemon);
    try {
      await until(() => daemon.scopedStreams === 1 && daemon.heldStatuses.length > 0, "a read in flight");
      daemon.publish({ event: "activity", seat: "left", activity: "idle", seq: 1 });
      await until(() => shows(viewer, "left | idle"), "the announced activity");
      daemon.releaseStatuses();
      await until(() => shows(viewer, "right | working"), "the held reads answered");
      expect(shows(viewer, "left | idle")).toBe(true);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "two viewers, one stalled, show the same activity and neither polls status",
  async () => {
    using daemon = streamingDaemon();
    const live = await openViewer(daemon);
    const stalled = await openViewer(daemon);
    try {
      await until(
        () => [live, stalled].every((viewer) => shows(viewer, "left | working")),
        "both viewers' first reads",
      );
      await until(() => daemon.scopedStreams === 2, "both activity streams");
      stalled.tty.delayOutput();
      daemon.publish({ event: "activity", seat: "left", activity: "idle", seq: 1 });
      await until(() => shows(live, "left | idle"), "the live viewer's activity");
      const reads = statusReads(daemon);
      await Bun.sleep(QUIET_MS);
      expect(statusReads(daemon)).toBe(reads);
      stalled.tty.completeOutput();
      await until(() => shows(stalled, "left | idle"), "the stalled viewer catching up");
      expect(shows(live, "left | idle")).toBe(true);
    } finally {
      await closeViewer(live);
      await closeViewer(stalled);
    }
  },
  TIMEOUT_MS,
);
