import { expect, test } from "bun:test";
import { until } from "../session/_fake-terminal.ts";
import { startWorkspaceDaemon } from "./_workspace-daemon.ts";
import { assessingDaemon, closeViewer, openViewer, requestsOf, shows } from "./_workspace-viewer.ts";

/*
 * A viewer of a daemon whose stream carries the state it assessed (`subscribe-events-assessed`): the stream tells a
 * busy seat from a quiet one, so no clock reads the status of a pane whose activity is known.
 */

/** Past the reads the stream's opening makes, and well before the layout clock's first tick. */
const OPENED_MS = 2500;
/** These tests wait out ticks of the five-second layout clock. */
const TIMEOUT_MS = 30_000;

test(
  "a busy pane's status is not read again on the clock that reads the layout",
  async () => {
    using daemon = assessingDaemon(startWorkspaceDaemon(), "working");
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | working") && shows(viewer, "right | working"), "first reads");
      await until(() => daemon.scopedStreams === 1, "the activity stream");
      const layouts = requestsOf(daemon, "workspaceGet");
      await until(() => requestsOf(daemon, "workspaceGet") > layouts, "the first tick of the layout clock");
      const reads = requestsOf(daemon, "status");
      await until(() => requestsOf(daemon, "workspaceGet") > layouts + 1, "the next tick");
      expect(requestsOf(daemon, "status")).toBe(reads);
      expect(shows(viewer, "left | working")).toBe(true);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "a pane follows the assessed state while the protocol 1 word stays working",
  async () => {
    using daemon = assessingDaemon(startWorkspaceDaemon());
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | idle") && daemon.scopedStreams === 1, "first reads");
      const reads = requestsOf(daemon, "status");
      const event = { event: "activity", seat: "left", activity: "working" };
      daemon.publish({ ...event, seq: 1, assessedActivity: "unknown" });
      await until(() => shows(viewer, "left | unknown"), "the unknown assessment");
      daemon.publish({ ...event, seq: 2, assessedActivity: "working" });
      await until(() => shows(viewer, "left | working"), "the working assessment");
      expect(requestsOf(daemon, "status")).toBe(reads);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "a program started again in a pane's seat is read, since its start says nothing of what it does",
  async () => {
    using daemon = assessingDaemon(startWorkspaceDaemon());
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | idle") && daemon.scopedStreams === 1, "first reads");
      daemon.publish({ event: "exit", seat: "left", activity: "dead", exitCode: 0, signal: null, seq: 1 });
      await until(() => shows(viewer, "left | dead"), "the exit");
      const reads = requestsOf(daemon, "status");
      daemon.activities.set("left", "waiting");
      daemon.publish({ event: "spawned", seat: "left", activity: "working", seq: 2 });
      await until(() => shows(viewer, "left | waiting"), "the new program's state");
      expect(requestsOf(daemon, "status")).toBe(reads + 1);
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);

test(
  "a pane whose status came without activity is read again, though the stream has nothing new to say",
  async () => {
    using daemon = assessingDaemon(startWorkspaceDaemon());
    daemon.activities.delete("left");
    const viewer = await openViewer(daemon);
    try {
      await until(() => shows(viewer, "left | unknown") && daemon.scopedStreams === 1, "first reads");
      await Bun.sleep(OPENED_MS);
      expect(shows(viewer, "left | unknown")).toBe(true);
      // The daemon's late reading finds the seat working, as it last said, so it publishes nothing.
      daemon.activities.set("left", "working");
      await until(() => shows(viewer, "left | working"), "the layout clock's read");
    } finally {
      await closeViewer(viewer);
    }
  },
  TIMEOUT_MS,
);
