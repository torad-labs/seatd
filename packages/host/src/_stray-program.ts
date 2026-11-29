/*
 * The program the containment suites' real worlds start in a containment (.dev/plans/macos-support, milestone 10):
 * it starts processes that get away from it in the ways a seat's do, writes each one's pid on a line of its own, then
 * `ready`, and waits until it is ended. Every process it starts is Bun waiting, never a system binary, since macOS
 * shows no other process the environment of its own. It holds nothing platform-bound.
 *
 * Its arguments are what it starts, in order:
 * - `own-session`: a child that starts its own session and keeps its environment.
 * - `orphaned`: a grandchild whose parent, a child of this program, has exited.
 * - `cleared`: a grandchild that starts its own session with an empty environment, whose parent has exited.
 * - `cleared-here`: a grandchild with an empty environment in this session, on its terminal, whose parent has exited.
 * - `forks-on-hangup`: one child now, and on each SIGHUP, which it ignores, eight more children.
 * - `ignores-stop`: one child now, while it ignores SIGHUP and SIGTERM itself.
 * - `nested`, then the argv a launch starts the rest with: that process, as a second containment's launch starts it.
 * - `exit-after <what>`: used by the program itself, starts one child as `what` says and exits.
 */

const WAITER: readonly string[] = [process.execPath, "--eval", "setInterval(() => undefined, 1_000_000);"];
const FORKS_PER_HANGUP = 8;
const WAIT_MS = 1_000_000;
const QUIET = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;

/** One child of this program, as `what` asks: in this session, or in its own with or without the environment. */
function startChild(what: string): Bun.Subprocess {
  if (what === "cleared") {
    return Bun.spawn([...WAITER], { ...QUIET, detached: true, env: {} });
  }
  if (what === "cleared-here") {
    return Bun.spawn([...WAITER], { ...QUIET, env: {} });
  }
  if (what === "own-session") {
    return Bun.spawn([...WAITER], { ...QUIET, detached: true });
  }
  return Bun.spawn([...WAITER], QUIET);
}

/** A grandchild started by a child of this program that exits once it has, and the grandchild's pid. */
async function grandchild(what: string): Promise<number> {
  const parent = Bun.spawn([process.execPath, import.meta.path, "exit-after", what], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const said = await new Response(parent.stdout).text();
  await parent.exited;
  return Number(said.trim());
}

/** Starts what the arguments ask, in order, and answers the pid of each. */
async function startAll(asked: readonly string[]): Promise<number[]> {
  const pids: number[] = [];
  for (let at = 0; at < asked.length; at += 1) {
    const what = asked[at] ?? "";
    if (what === "nested") {
      pids.push(Bun.spawn([...asked.slice(at + 1), ...WAITER], QUIET).pid);
      return pids;
    }
    if (what === "orphaned" || what === "cleared" || what === "cleared-here") {
      pids.push(await grandchild(what));
    } else if (what === "ignores-stop") {
      process.on("SIGHUP", () => undefined);
      process.on("SIGTERM", () => undefined);
      pids.push(startChild("idle").pid);
    } else if (what === "forks-on-hangup") {
      process.on("SIGHUP", () => {
        for (let fork = 0; fork < FORKS_PER_HANGUP; fork += 1) {
          startChild("idle");
        }
      });
      pids.push(startChild("idle").pid);
    } else {
      pids.push(startChild(what).pid);
    }
  }
  return pids;
}

const [first, second] = Bun.argv.slice(2);
if (first === "exit-after") {
  const child = startChild(second ?? "idle");
  child.unref();
  await Bun.write(Bun.stdout, `${child.pid}\n`);
  process.exit(0);
}
const pids: readonly number[] = await startAll(Bun.argv.slice(2));
await Bun.write(Bun.stdout, `${[...pids, "ready"].join("\n")}\n`);
setInterval(() => undefined, WAIT_MS);
