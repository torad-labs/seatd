import { expect, test } from "bun:test";
import type { ProgramJsonObject } from "@seatd/client/program-types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { PlainPlace } from "../../daemon/e2e/_plain-daemon.ts";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { finished, isolated, LIMIT_MS, snapshot, waitUntil } from "./_program-session.ts";
import { applications, launch, setup } from "./_settlement.ts";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const NAME_LENGTH = 8;
const KILLS = 4;
const STOPS = 2;
const SLOTS = [
  { id: "one", subject: "first" },
  { id: "two", subject: "second" },
];
const WORK: ProgramJsonObject = { version: 1, capacity: SLOTS.length, maxActions: 8, slots: SLOTS };

/** What the launcher does when asked `--help`: waits until it is released, then answers as the real one. */
function holds(dir: string): string {
  return `while [ -e ${dir}/hold ]; do sleep 0.05; done`;
}

/** A launcher in the daemon's place: what it was asked and started, and the hold on its answer to `--help`. */
interface HeldLauncher {
  readonly path: string;
  /** The process of each `--help` asked so far, in order. */
  asked(): Promise<readonly number[]>;
  /** How many tools it was told to start. */
  started(): Promise<number>;
  /** Lets every `--help`, asked or still to come, answer. */
  release(): void;
}

async function linesOf(path: string): Promise<string[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return [];
  }
  return (await file.text()).split("\n").filter((line) => line !== "");
}

/**
 * The real launcher behind a script that notes each `--help` it is asked and holds its answer until
 * released, and notes each tool it is told to start. `onHelp` is what it does instead of holding.
 */
async function heldLauncher(
  resources: AsyncDisposableStack,
  onHelp: (dir: string) => string = holds,
): Promise<HeldLauncher> {
  const dir = `/tmp/seatd-probe-${crypto.randomUUID().slice(0, NAME_LENGTH)}`;
  const path = `${dir}/launcher`;
  const script = [
    "#!/bin/sh",
    'case "$*" in',
    `  --help) echo $$ >> ${dir}/asked; ${onHelp(dir)} ;;`,
    `  *--managed-v2*) echo start >> ${dir}/started ;;`,
    "esac",
    `exec ${PIPE} "$@"`,
  ];
  await Bun.write(`${dir}/hold`, "held");
  await Bun.write(path, `${script.join("\n")}\n`);
  Bun.spawnSync(["chmod", "700", path]);
  resources.defer(() => {
    Bun.spawnSync(["rm", "-rf", dir]);
  });
  return {
    path,
    asked: async () => (await linesOf(`${dir}/asked`)).map(Number),
    started: async () => (await linesOf(`${dir}/started`)).length,
    release: (): void => {
      Bun.spawnSync(["rm", "-f", `${dir}/hold`]);
    },
  };
}

/** Waits until the launcher was asked `--help` `count` times, and gives the process of each. */
async function askedTimes(launcher: HeldLauncher, count: number): Promise<readonly number[]> {
  return await waitUntil(`${count} asked --help`, async () => {
    const asked = await launcher.asked();
    if (asked.length >= count) {
      return asked;
    }
  });
}

type Slots = NonNullable<ReturnType<Batches["read"]>>["slots"];
/** The slots of the batch `cut`, once none of them is waiting or at work. */
function endedSlots(root: string): Slots | undefined {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const found = new Batches(store).read("cut")?.slots ?? [];
  const atWork = ["queued", "active", "withdrawing"];
  if (found.length === SLOTS.length && !found.some((slot) => atWork.includes(slot.state))) {
    return found;
  }
}

async function startBatch(
  resources: AsyncDisposableStack,
): Promise<{ launcher: HeldLauncher; session: Awaited<ReturnType<typeof isolated>>; cut: Promise<unknown> }> {
  const launcher = await heldLauncher(resources);
  const session = await isolated(resources, { [SEATD_VARIABLE.managedLauncher.current]: launcher.path });
  const { home } = session.daemon.place;
  const plan = JSON.parse(JSON.stringify(setup(home, "none")));
  const cut = Promise.allSettled([session.daemon.host.programs.batch({ id: "cut", plan, batch: WORK })]);
  return { launcher, session, cut };
}

const SUCCESS: {
  slots: { id: string; state: string; disposition: string }[];
  starts: number;
  measurements: number;
} = {
  slots: SLOTS.map(({ id }) => ({ id, state: "settled", disposition: "success" })),
  starts: SLOTS.length,
  measurements: SLOTS.length,
};

async function batchResult(
  launcher: HeldLauncher,
  { home, root }: PlainPlace,
): Promise<{ slots: Slots; starts: number; measurements: number }> {
  const slots = await waitUntil("the slots to end", () => endedSlots(root));
  return {
    slots,
    starts: await launcher.started(),
    measurements: (await applications(home, "measure")).length,
  };
}

test(
  "a daemon killed again and again while it asks the launcher what it takes starts each slot's tool exactly once",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { launcher, session, cut } = await startBatch(resources);
    for (let kill = 1; kill <= KILLS; kill += 1) {
      // Each daemon asks once for each slot before it starts anything, and is killed while it waits.
      await askedTimes(launcher, kill * SLOTS.length);
      await session.restart();
    }
    await cut;
    expect(await launcher.started()).toBe(0);

    launcher.release();
    // Nobody asks the last daemon for anything: it starts the slots again by itself.
    expect(await batchResult(launcher, session.daemon.place)).toMatchObject(SUCCESS);
  },
  LIMIT_MS,
);

test(
  "a daemon stopped the ordinary way while it begins a launch, with its launcher and then alone, starts each tool once",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { launcher, session, cut } = await startBatch(resources);
    // A service manager stops the daemon and the launchers it is asking at once.
    const asked = await askedTimes(launcher, SLOTS.length);
    const stopped = session.restart("stop");
    for (const pid of asked) {
      process.kill(pid, "SIGTERM");
    }
    await stopped;
    await cut;
    // The next daemon is stopped alone, and its launchers answer while it stops: by then it takes no spawn.
    await askedTimes(launcher, asked.length + SLOTS.length);
    const again = session.restart("stop");
    launcher.release();
    await again;

    expect(await batchResult(launcher, session.daemon.place)).toMatchObject(SUCCESS);
  },
  LIMIT_MS,
);

test(
  "a launcher stopped from outside while it is asked is asked again without anyone's doing, and its tool starts once",
  async () => {
    await using resources = new AsyncDisposableStack();
    const launcher = await heldLauncher(resources);
    const { daemon } = await isolated(resources, { [SEATD_VARIABLE.managedLauncher.current]: launcher.path });
    const { home } = daemon.place;
    const id = "stopped";
    const running = daemon.host.programs.run(launch(id, setup(home, "none")));
    // What a stop of the daemon's service, or the end of its terminal, does to every process in it. The
    // daemon itself goes on here.
    for (const [index, stop] of (["SIGTERM", "SIGHUP"] as const).entries()) {
      const asked = (await askedTimes(launcher, index + 1)).at(index);
      if (asked === undefined) {
        throw new Error("Missing the --help to stop");
      }
      process.kill(asked, stop);
    }
    await askedTimes(launcher, STOPS + 1);
    expect(await launcher.started()).toBe(0);

    launcher.release();
    await running;
    const { cut, endpoint } = await snapshot(daemon, id);
    expect(endpoint.fault).toBeUndefined();
    expect(cut).toMatchObject({ disposition: "success", cleanup: "proven" });
    expect(await launcher.started()).toBe(1);
    expect(await applications(home, "measure")).toHaveLength(1);
  },
  LIMIT_MS,
);

test(
  "a launcher that fails by itself when asked is not asked again: the run ends with what it said",
  async () => {
    await using resources = new AsyncDisposableStack();
    const launcher = await heldLauncher(resources, () => "exit 3");
    const { daemon } = await isolated(resources, { [SEATD_VARIABLE.managedLauncher.current]: launcher.path });
    const id = "broken";
    await Promise.allSettled([daemon.host.programs.run(launch(id, setup(daemon.place.home, "none")))]);
    const { endpoint } = await finished(daemon, id);
    expect(endpoint.fault).toContain("does not run: --help ended with 3");
    expect(await launcher.asked()).toHaveLength(1);
    expect(await launcher.started()).toBe(0);
  },
  LIMIT_MS,
);
