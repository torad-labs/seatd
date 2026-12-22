import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { buildWorkflow } from "@seatd/workflow/compiler";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { publish, replayDirectory } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { verified } from "../src/control/commands.service.ts";
import { advance } from "../src/run/advance.machine.ts";
import { Coordinator } from "../src/run/coordinator.service.ts";
import { newRun } from "../src/run/graph.machine.ts";
import type { Effect } from "../src/run/graph.types.ts";
import type { Ingress } from "../src/run/ingress.service.ts";
import { command } from "../src/run/managed.adapter.ts";
import { RunningSessions } from "../src/run/running-sessions.service.ts";

/*
 * A session that is over may have left its reply in a journal nobody has read to the end. The daemon's word that it is
 * over never costs the step that reply: not when it was written while the daemon was asked, and not when the
 * coordinator stops while it is being read.
 */

const LIMIT_MS = 30_000;
const TICK_MS = 25;
const RUN = "unread";
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const OVER: ReadonlySet<string> = new Set(["failed", "exited", "settled"]);

/** A session that answers once its workspace has `go`, read by a translator that stands still while `stuck` is there. */
function workflowOf(cwd: string): string {
  const answer = JSON.stringify({ reply: "read" });
  const template = {
    adapter: "acp",
    workspace: "isolated",
    cwd,
    argv: [process.execPath, `${import.meta.dir}/_journal-peer.ts`, answer, "wait"],
    interfaces: ["conversation@1", "prompt@1"],
    actions: ["input", "permission"],
  };
  return `import { agent, flow, implementation, session, workflow } from "@seatd/workflow";
const work = agent("work", {
  session: session("worker", ${JSON.stringify(template)}), prompt: "wait", deadline: "10m", result: { reply: "string" },
});
export default workflow("unread", flow(work), { translator: { derives: ["seen"], run: implementation("./reader.ts", "read") } });
`;
}

function readerOf(folder: string): string {
  const standsStill = `[ -e "${folder}/stuck" ] && : > "${folder}/started"`;
  return `export function read() {
  while (Bun.spawnSync(["/bin/sh", "-c", ${JSON.stringify(standsStill)}]).exitCode === 0) Bun.sleepSync(${TICK_MS});
  return {};
}
`;
}

async function until(isTrue: () => Promise<boolean>): Promise<void> {
  const started = Date.now();
  while (!(await isTrue())) {
    if (Date.now() - started > LIMIT_MS) {
      throw new Error("what the test waits for did not come");
    }
    await Bun.sleep(TICK_MS);
  }
}

interface Scene {
  readonly store: WorkflowStore;
  readonly root: string;
  readonly folder: string;
  readonly effect: Effect;
  /** Lets the session answer, and comes back once the daemon says it is over. */
  end(): Promise<void>;
  ingress(signal: AbortSignal): Ingress;
}

/** A step whose session waits, its journal read as far as it goes by a coordinator that has since stopped. */
async function withWaitingSession(check: (scene: Scene) => Promise<void>): Promise<void> {
  const place = await plainPlace("private");
  const daemon = await bootPlainDaemon(place, {
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
  });
  const { root } = place;
  try {
    using dir = replayDirectory();
    await Bun.write(`${dir.path}/unread.ts`, workflowOf(place.home));
    await Bun.write(`${dir.path}/reader.ts`, readerOf(dir.path));
    using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
    const at = Date.now();
    const run = newRun(verified(await buildWorkflow(`${dir.path}/unread.ts`)), { id: RUN, at });
    advance(run, at);
    store.create(run);
    const coordinator = new Coordinator(store, root);
    await until(async () => {
      coordinator.tick();
      await Promise.all(coordinator.tasks);
      const [effect] = store.read(RUN).effects;
      return effect?.state === "actuated" && (await Bun.file(`${effect.workspace}/launcher.pid`).exists());
    });
    await coordinator.stop();
    const [effect] = store.read(RUN).effects;
    if (effect === undefined) {
      throw new Error("the step was never launched");
    }
    await check({
      store,
      root,
      folder: dir.path,
      effect,
      end: async () => {
        await Bun.write(`${effect.workspace}/go`, "");
        await until(async () =>
          OVER.has((await command(root, { op: "inspect", launchKey: effect.id })).status),
        );
      },
      ingress: (signal: AbortSignal) => ({ store, id: RUN, effect, root, signal }),
    });
  } finally {
    await daemon.close();
    await removePlace(place);
  }
}

/** The daemon's socket under another root: `first` runs to its end before a word goes through. */
function delayed(
  root: string,
  options: { daemon: string; failed(error: unknown): void; first(): Promise<void> },
): Disposable {
  const { failed } = options;
  const links = new Map<Bun.Socket, Promise<Bun.Socket>>();
  const link = (front: Bun.Socket): Promise<Bun.Socket> =>
    options.first().then(() =>
      Bun.connect({
        unix: `${options.daemon}/seatd.sock`,
        socket: {
          data(_back: Bun.Socket, bytes: Uint8Array): void {
            front.write(bytes);
          },
        },
      }),
    );
  const listener = Bun.listen({
    unix: `${root}/seatd.sock`,
    socket: {
      open(front: Bun.Socket): void {
        links.set(front, link(front));
      },
      data(front: Bun.Socket, bytes: Uint8Array): void {
        const copy = Uint8Array.from(bytes);
        void links.get(front)?.then((back) => back.write(copy), failed);
      },
      close(front: Bun.Socket): void {
        void links.get(front)?.then((back) => back.terminate(), failed);
        links.delete(front);
      },
    },
  });
  return {
    [Symbol.dispose](): void {
      listener.stop(true);
    },
  };
}

const REPLY = [{ output: { reply: "read" } }];
const going = (): AbortSignal => new AbortController().signal;

test(
  "a reply written while the daemon was asked about its quiet session is accepted, though the session is over",
  async () => {
    await withWaitingSession(async ({ store, root, end, ingress }) => {
      using other = replayDirectory();
      publish(`${other.path}/host.token`, await Bun.file(`${root}/host.token`).text());
      const faults: unknown[] = [];
      const failed = (error: unknown): void => {
        faults.push(error);
      };
      using _socket = delayed(other.path, { daemon: root, failed, first: end });
      const sessions = new RunningSessions(store, other.path, 0);
      await until(async () => !(await sessions.read(ingress(going()))));
      expect(store.read(RUN).accepted).toMatchObject(REPLY);
      expect(faults).toEqual([]);
    });
  },
  LIMIT_MS * 2,
);

test(
  "a coordinator that stops while it reads the reply of a session that is over leaves it to the next one",
  async () => {
    await withWaitingSession(async ({ store, root, folder, end, ingress }) => {
      const sessions = new RunningSessions(store, root, 0);
      expect(await sessions.read(ingress(going()))).toBe(true);
      await end();
      await Bun.write(`${folder}/stuck`, "");
      const stopping = new AbortController();
      const reading = sessions.read(ingress(stopping.signal)).catch((error: unknown) => error);
      await until(() => Bun.file(`${folder}/started`).exists());
      stopping.abort();
      expect(await reading).toBeInstanceOf(Error);
      expect(store.read(RUN).effects).toMatchObject([{ state: "actuated" }]);

      await Bun.file(`${folder}/stuck`).unlink();
      const next = new RunningSessions(store, root, 0);
      await until(async () => {
        await next.read(ingress(going()));
        return store.read(RUN).accepted.length > 0;
      });
      expect(store.read(RUN).accepted).toMatchObject(REPLY);
    });
  },
  LIMIT_MS * 2,
);
