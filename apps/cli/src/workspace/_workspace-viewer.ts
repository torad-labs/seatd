import { RioScreen } from "@seatd/screen-engine";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { createFakeTerminal, type FakeTerminal } from "../session/_fake-terminal.ts";
import type { startWorkspaceDaemon } from "./_workspace-daemon.ts";
import { runWorkspaceSession } from "./workspace-session.service.ts";

/** What the daemon lists when it offers its scoped activity stream. */
const STREAM = "subscribe-events";
/** What it lists beside it when that stream can also carry the state it assessed. */
const ASSESSED = ["subscribe-events-filter", "subscribe-events-assessed"];
const PREFIX = "\u0001";
/** How often `within` looks again. */
const POLL_MS = 10;
const ENVIRONMENT: CliEnvironment = {
  cwd: "/tmp",
  env: {},
  isStdinTty: true,
  readStdin: async () => "",
  output: { out: () => undefined, err: () => undefined },
};
type WorkspaceDaemon = ReturnType<typeof startWorkspaceDaemon>;
/** One workspace viewer on a fake terminal, its frame kept by a real screen. */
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
  viewer.tty.completeOutput();
  viewer.tty.signal();
  await viewer.ended;
  viewer.screen[Symbol.dispose]();
}
function shows(viewer: Viewer, label: string): boolean {
  return viewer.screen.frame().includes(label);
}
function requestsOf(daemon: WorkspaceDaemon, verb: string): number {
  return daemon.requests.filter((request) => request.verb === verb).length;
}
/** A stand-in that offers the stream, with both pane seats assessed `assessed`. */
function streamingDaemon(daemon: WorkspaceDaemon, assessed = "idle"): WorkspaceDaemon {
  daemon.capabilities = [STREAM];
  daemon.activities.set("left", assessed);
  daemon.activities.set("right", assessed);
  return daemon;
}
/** A stand-in whose stream also carries what it assessed, as a current daemon's does. */
function assessingDaemon(daemon: WorkspaceDaemon, assessed = "idle"): WorkspaceDaemon {
  streamingDaemon(daemon, assessed);
  daemon.capabilities.push(...ASSESSED);
  return daemon;
}
/** Waits for `isDone` no longer than `ms`: a condition that must come sooner than a slower clock would bring it. */
async function within(ms: number, isDone: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!isDone()) {
    if (Date.now() > deadline) {
      throw new Error(`${label} did not come within ${ms} ms`);
    }
    await Bun.sleep(POLL_MS);
  }
}

export { assessingDaemon, closeViewer, openViewer, requestsOf, shows, streamingDaemon, type Viewer, within };
