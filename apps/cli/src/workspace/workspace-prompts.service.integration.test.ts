import { expect, test } from "bun:test";
import { until } from "../session/_fake-terminal.ts";
import { startWorkspaceDaemon } from "./_workspace-daemon.ts";
import { closeViewer, openViewer, shows, type Viewer } from "./_workspace-viewer.ts";

/*
 * Keys typed ahead of a workspace prompt: what one read holds after a prompt's Enter goes, once the prompt's action is
 * done, where a person typing slowly would have sent it.
 */

const PREFIX = "\u0001";

/** A viewer on the daemon's workspace, both of whose panes are drawn, closed once `use` is done with it. */
async function withViewer(
  daemon: ReturnType<typeof startWorkspaceDaemon>,
  use: (viewer: Viewer) => Promise<void>,
): Promise<void> {
  const viewer = await openViewer(daemon);
  try {
    await until(() => shows(viewer, "left ready") && shows(viewer, "right ready"), "both panes");
    await use(viewer);
  } finally {
    await closeViewer(viewer);
  }
}

test("keys pasted after a pane removal, and those typed while it runs, reach the pane left, in order", async () => {
  using daemon = startWorkspaceDaemon();
  await withViewer(daemon, async ({ tty }) => {
    tty.type(`${PREFIX}xyes\rfirst `);
    tty.type("second");

    const written = (): string => daemon.writes.map((write) => write.text).join("");
    await until(() => written().length >= "first second".length, "the keys typed ahead");
    expect(written()).toBe("first second");
    expect(new Set(daemon.writes.map((write) => write.seat))).toEqual(new Set(["right"]));
  });
});

test("a new window's name and seat typed in one read answer its two prompts", async () => {
  using daemon = startWorkspaceDaemon();
  await withViewer(daemon, async ({ tty }) => {
    tty.type(`${PREFIX}cextra\rright\r`);

    await until(() => daemon.workspace.windows.length === 2, "the new window");
    expect(daemon.workspace.windows[1]).toMatchObject({
      name: "extra",
      root: { kind: "pane", seat: "right" },
    });
    expect(daemon.writes).toEqual([]);
  });
});
