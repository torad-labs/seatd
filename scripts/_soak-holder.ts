/**
 * bun scripts/_soak-holder.ts [minutes] > evidence.jsonl
 * Each minute is a checkpoint. A new invocation starts a new run, never joins two
 * short samples into a day. Only an uninterrupted run ends with a verdict.
 */
import {
  type HolderActivityRig,
  holderActivityRig,
  until,
  unwrap,
} from "../apps/feature-daemon/e2e/_holder-activity-rig.ts";

const MINUTE_MS = 60_000;
const DAY = 1440;
const TAIL_BYTES = 32;
const SEATS = 50;
const ROUNDS = 6;
const P95 = 0.95;
const LINE = /\r?\n/u;
const SPACE = /\s+/u;
const FD = /^f\d+$/u;
const PROGRAM = [
  "stty -echo || exit 1",
  "next=1",
  "while IFS= read -r number; do",
  '  if [ "$number" != "$next" ]; then echo error >> "$1"; exit 2; fi',
  '  printf "%s\\n" "$number" >> "$1" || exit 3',
  "  next=$((next + 1))",
  "done",
].join("\n");

async function command(argv: string[]): Promise<string> {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "inherit" });
  const text = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) {
    throw new Error(`${argv[0]} failed`);
  }
  return text;
}

interface Sample {
  readonly pid: number;
  readonly rssKiB: number;
  readonly cpuTime: string;
  readonly cpuPercent: number;
  readonly descriptors: number;
}

async function resources(pid: number): Promise<Sample> {
  const id = String(pid);
  const sample = await command(["ps", "-p", id, "-o", "rss=,time=,%cpu="]);
  const [rssKiB, cpuTime, cpuPercent] = sample.trim().split(SPACE);
  let descriptors: number;
  if (process.platform === "linux") {
    descriptors = (await command(["ls", "-1", `/proc/${pid}/fd`])).trim().split(LINE).length;
  } else {
    descriptors = (await command(["lsof", "-nP", "-p", id, "-Ff"]))
      .split(LINE)
      .filter((line) => FD.test(line)).length;
  }
  if (!(Number(rssKiB) > 0 && descriptors > 0 && cpuTime && cpuPercent)) {
    throw new Error("missing process sample");
  }
  return { pid, rssKiB: Number(rssKiB), cpuTime, cpuPercent: Number(cpuPercent), descriptors };
}

async function launch(rig: HolderActivityRig, seat: string): Promise<string> {
  const path = `${rig.home}/work/${seat}.log`;
  unwrap(
    await rig.host.spawn({
      seat,
      provider: "/bin/sh",
      extraArgs: ["-c", PROGRAM, "sh", path],
      workDir: `${rig.home}/work`,
    }),
  );
  return path;
}

async function exchange(
  rig: HolderActivityRig,
  seat: string,
  path: string,
  sequence: number,
): Promise<number> {
  const start = performance.now();
  unwrap(await rig.host.write({ seat, bytes: `${sequence}\n` }));
  await until(async () => {
    const file = Bun.file(path);
    if (!(await file.exists())) {
      return;
    }
    const reply = (await file.slice(Math.max(0, file.size - TAIL_BYTES)).text()).trim().split(LINE).at(-1);
    if (reply === "error") {
      throw new Error(`${seat} received a duplicate or gap at ${sequence}`);
    }
    if (reply === String(sequence)) {
      return true;
    }
  }, `${seat} receipt ${sequence}`);
  return performance.now() - start;
}

/** Pace the same client serially, so every latency includes the child receipt, not a client queue. */
async function series(count: number, visit: (index: number) => Promise<void>): Promise<void> {
  async function next(index: number): Promise<void> {
    if (index < count) {
      await visit(index);
      await next(index + 1);
    }
  }
  await next(0);
}

async function run(minutes: number): Promise<void> {
  const rig = await holderActivityRig();
  try {
    const seats: { seat: string; path: string }[] = [];
    await series(SEATS, async (index: number) => {
      const seat = `soak-${index}`;
      seats.push({ seat, path: await launch(rig, seat) });
    });
    const started = performance.now();
    await series(minutes, async (index: number) => {
      const minute = index + 1;
      const delays: number[] = [];
      await series(ROUNDS, async (tick: number) => {
        const seq = index * ROUNDS + tick + 1;
        await series(seats.length, async (at: number) => {
          const entry = seats.at(at);
          if (entry === undefined) {
            throw new Error("missing seat");
          }
          delays.push(await exchange(rig, entry.seat, entry.path, seq));
        });
        await Bun.sleep(Math.max(0, started + (seq * MINUTE_MS) / ROUNDS - performance.now()));
      });
      delays.sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          minute,
          elapsedMs: performance.now() - started,
          checked: delays.length,
          p95Ms: delays[Math.ceil(delays.length * P95) - 1],
          maxMs: delays.at(-1),
          daemon: await resources(rig.daemonPid),
          holder: await resources(rig.holderPid),
        }),
      );
    });
    const expected = Array.from({ length: minutes * ROUNDS }, (_, index) => `${index + 1}\n`).join("");
    await Promise.all(
      seats.map(async ({ seat, path }) => {
        if ((await Bun.file(path).text()) !== expected) {
          throw new Error(`${seat} did not receive the complete sequence exactly once`);
        }
      }),
    );
    console.log(
      JSON.stringify({
        minutes,
        seats: seats.length,
        checked: minutes * ROUNDS * seats.length,
        passed: true,
      }),
    );
  } finally {
    await rig.close();
  }
}

const duration = Number(Bun.argv[2] ?? DAY);
if (!Number.isSafeInteger(duration) || duration < 1) {
  throw new Error("expected a positive number of minutes");
}
await run(duration);
