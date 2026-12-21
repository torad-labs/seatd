import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { until } from "../../cli/src/session/_fake-terminal.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, unwrap } from "./_harness.ts";
import { realPair, viewer, workspaceFor } from "./_native-workspace.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TIMEOUT_MS = 20_000;

test(
  "a native viewer shows a pane's program exit as its seat's activity, from the daemon's stream",
  async () => {
    const daemon = await realPair(cleanups);
    const workspace = await workspaceFor(daemon);
    const { screen } = await viewer({ daemon, workspace, cleanups });
    await until(() => screen.frame().includes("RIGHT"), "both real terminals");
    expect(unwrap(await drive(daemon.root, daemon.host.kill("right"))).isKilled).toBe(true);
    await until(() => screen.frame().includes("right | dead"), "the exit as the pane's activity");
    expect(screen.frame()).not.toContain("left | dead");
  },
  TIMEOUT_MS,
);
