import { expect, test } from "bun:test";
import { until } from "../session/_fake-terminal.ts";
import { startWorkspaceDaemon } from "./_workspace-daemon.ts";
import { closeViewer, openViewer, requestsOf, shows, streamingDaemon, within } from "./_workspace-viewer.ts";

/** Two of the one-second clock's ticks, and some slack: long enough for a polling viewer to read again. */
const QUIET_MS = 2500;
/** Sooner than the five-second clock while the stream is live could bring it. */
const PROMPT_MS = 2500;
/** Well inside the gap before the next five-second tick, which would also read the seat. */
const AT_ONCE_MS = 1000;
/** These tests wait out clock ticks. */
const TIMEOUT_MS = 30_000;

test(
  "a lost subscribe reply reconnects without a refusal",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    daemon.state.subscribes = "disconnect";
    const viewer = await openViewer(daemon);
    try {
      await within(PROMPT_MS, () => daemon.scopedStreams === 1, "the recovered stream");
      expect(shows(viewer, "pane activity stream refused")).toBe(false);
      daemon.publish({ event: "activity", seat: "left", activity: "waiting", seq: 1 });
      await until(() => shows(viewer, "left | waiting"), "streamed activity");
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "a status without activity does not make repeated working events trigger fresh reads",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    const viewer = await openViewer(daemon);
    try {
      await until(() => daemon.scopedStreams === 1 && shows(viewer, "left | idle"), "initial activity");
      daemon.activities.delete("left");
      daemon.publish({ event: "activity", seat: "left", activity: "working", seq: 1 });
      await until(() => shows(viewer, "left | unknown"), "status without activity");
      const reads = requestsOf(daemon, "status");
      daemon.publish({ event: "activity", seat: "left", activity: "working", seq: 2 });
      daemon.publish({ event: "activity", seat: "right", activity: "waiting", seq: 3 });
      await until(() => shows(viewer, "right | waiting"), "following stream word");
      expect(requestsOf(daemon, "status")).toBe(reads);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "two viewers, one with its terminal output stalled, show the same activity and neither polls status",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    const live = await openViewer(daemon);
    const stalled = await openViewer(daemon);
    try {
      await until(
        () => [live, stalled].every((viewer) => shows(viewer, "left | idle")),
        "both viewers' first reads",
      );
      await until(() => daemon.scopedStreams === 2, "both activity streams");
      stalled.tty.delayOutput();
      daemon.publish({ event: "activity", seat: "left", activity: "waiting", seq: 1 });
      await until(() => shows(live, "left | waiting"), "the live viewer's activity");
      const reads = requestsOf(daemon, "status");
      await Bun.sleep(QUIET_MS);
      expect(requestsOf(daemon, "status")).toBe(reads);
      stalled.tty.completeOutput();
      await until(() => shows(stalled, "left | waiting"), "the stalled viewer catching up");
      expect(shows(live, "left | waiting")).toBe(true);
    } finally {
      await closeViewer(live);
      await closeViewer(stalled);
    }
  },
  TIMEOUT_MS,
);

test(
  "a viewer that ends while its stream's subscribe is unanswered leaves no connection open",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    daemon.state.subscribes = "hold";
    const viewer = await openViewer(daemon);
    await until(() => daemon.heldSubscribes.length === 1, "the subscribe in flight");
    await closeViewer(viewer);
    await until(() => daemon.connections === 0, "every connection closed");
    for (const answer of daemon.heldSubscribes.splice(0)) {
      answer();
    }
    expect(daemon.scopedStreams).toBe(0);
    expect(daemon.connections).toBe(0);
  },
  TIMEOUT_MS,
);

test(
  "a viewer that ends while a status read is held leaves no connection open",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    daemon.state.shouldHoldStatuses = true;
    const viewer = await openViewer(daemon);
    await until(() => daemon.scopedStreams === 1 && daemon.heldStatuses.length > 0, "a read in flight");
    await closeViewer(viewer);
    await until(() => daemon.connections === 0, "every connection closed");
    daemon.releaseStatuses();
    expect(daemon.connections).toBe(0);
  },
  TIMEOUT_MS,
);

test(
  "a daemon that refuses the stream is told once, and the viewer keeps reading status every second",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    daemon.state.subscribes = "refuse";
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | idle"), "status reads");
      await until(() => shows(viewer, "pane activity stream refused"), "the refusal shown");
      const reads = requestsOf(daemon, "status");
      daemon.activities.set("right", "waiting");
      await until(() => shows(viewer, "right | waiting"), "the next second's read");
      await Bun.sleep(QUIET_MS);
      expect(requestsOf(daemon, "subscribeEvents")).toBe(1);
      expect(requestsOf(daemon, "status")).toBeGreaterThan(reads);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "when the stream ends, the one-second reads take its place at once",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "right | idle"), "first reads");
      await until(() => daemon.scopedStreams === 1, "the activity stream");
      // Past the first tick, so the clock runs at the live stream's period.
      await Bun.sleep(QUIET_MS);
      const reads = requestsOf(daemon, "status");
      daemon.activities.set("right", "waiting");
      daemon.endStreams();
      await within(
        PROMPT_MS,
        () => shows(viewer, "right | waiting"),
        "the keyed read after the stream ended",
      );
      expect(requestsOf(daemon, "status")).toBeGreaterThan(reads);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "a read dropped by a second reported loss is made again at once",
  async () => {
    using daemon = streamingDaemon(startWorkspaceDaemon());
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | idle") && shows(viewer, "right | idle"), "first reads");
      await until(() => daemon.scopedStreams === 1, "the activity stream");
      await Bun.sleep(QUIET_MS);
      daemon.state.shouldHoldStatuses = true;
      daemon.publish({ event: "diverged", seat: "left", activity: "idle", seq: 1 });
      await until(() => daemon.heldStatuses.length === 2, "the reads after the first loss");
      daemon.publish({ event: "diverged", seat: "left", activity: "idle", seq: 2 });
      // The stream delivers in order: once right shows waiting, the second loss has been heard.
      daemon.publish({ event: "activity", seat: "right", activity: "waiting", seq: 3 });
      await until(() => shows(viewer, "right | waiting"), "the second loss heard");
      daemon.activities.set("left", "waiting");
      const reads = requestsOf(daemon, "status");
      daemon.releaseStatuses();
      await within(AT_ONCE_MS, () => shows(viewer, "left | waiting"), "the read made again");
      expect(requestsOf(daemon, "status")).toBeGreaterThan(reads);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);
