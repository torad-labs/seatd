import { expect, test } from "bun:test";
import type { Batch } from "@seatd/program/reactions";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { isolated, LIMIT_MS, snapshot, waitUntil } from "./_program-session.ts";
import { applications, launch, setup } from "./_settlement.ts";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const NAME_LENGTH = 8;
const KILLS = 4;
const SLOTS: Batch["slots"] = [
  { id: "one", subject: "first" },
  { id: "two", subject: "second" },
];
const WORK: Batch = { version: 1, capacity: SLOTS.length, maxActions: 8, slots: SLOTS };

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
 * released, and notes each tool it is told to start.
 */
async function heldLauncher(resources: AsyncDisposableStack): Promise<HeldLauncher> {
  const dir = `/tmp/seatd-probe-${crypto.randomUUID().slice(0, NAME_LENGTH)}`;
  const path = `${dir}/launcher`;
  const script = [
    "#!/bin/sh",
    'case "$*" in',
    `  --help) echo $$ >> ${dir}/asked; while [ -e ${dir}/hold ]; do sleep 0.05; done ;;`,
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

test(
  "a daemon killed again and again while it asks the launcher what it takes starts each slot's tool exactly once",
  async () => {
    await using resources = new AsyncDisposableStack();
    const launcher = await heldLauncher(resources);
    const session = await isolated(resources, { [SEATD_VARIABLE.managedLauncher.current]: launcher.path });
    const { home, root } = session.daemon.place;
    const plan = JSON.parse(JSON.stringify(setup(home, "none")));
    const cut = Promise.allSettled([session.daemon.host.programs.batch({ id: "cut", plan, batch: WORK })]);
    for (let kill = 1; kill <= KILLS; kill += 1) {
      // Each daemon asks once for each slot before it starts anything, and is killed while it waits.
      await askedTimes(launcher, kill * SLOTS.length);
      await session.restart();
    }
    await cut;
    expect(await launcher.started()).toBe(0);

    launcher.release();
    // Nobody asks the last daemon for anything: it starts the slots again by itself.
    const slots = await waitUntil("the slots to end", () => Promise.resolve(endedSlots(root)));
    expect(slots).toMatchObject(SLOTS.map(({ id }) => ({ id, state: "settled", disposition: "success" })));
    expect(await launcher.started()).toBe(SLOTS.length);
    expect(await applications(home, "measure")).toHaveLength(SLOTS.length);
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
    const [first] = await askedTimes(launcher, 1);
    if (first === undefined) {
      throw new Error("Missing the first --help");
    }
    // What a stop of the daemon's service does to every process in it. The daemon itself goes on here.
    process.kill(first, "SIGTERM");
    await askedTimes(launcher, 2);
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
