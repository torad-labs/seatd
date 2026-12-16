import { createFlockPathLease } from "../darwin/flock-path-lease.adapter.ts";
import { createAbstractPathLease } from "../linux/abstract-path-lease.adapter.ts";
import type { PathLease } from "../path-lease.port.ts";

/*
 * Another process that acts on a path lease, for the lease's suite: it begins or takes its platform's lease on the
 * path it is given (Linux's under the prefix it is given), starts a child that outlives it when asked to, says what
 * it was answered on one line, and, when it holds the lease, waits to be killed.
 */

const [platform = "", path = "", prefix = "", how = "", withChild = ""]: readonly string[] =
  Bun.argv.slice(2);
let lease: PathLease = createAbstractPathLease({ prefix });
if (platform === "darwin") {
  lease = createFlockPathLease();
}
/** Asks once: a lease taken and then begun would be refused the second by the first. */
function acquire(): ReturnType<PathLease["begin"]> {
  if (how === "begin") {
    return lease.begin(path);
  }
  return lease.take(path);
}
const acquired = acquire();
if (!acquired.ok) {
  await Bun.write(Bun.stdout, `${JSON.stringify({ answer: acquired.error.reason })}\n`);
  process.exit(0);
}
if (how !== "begin") {
  acquired.value.release();
  await Bun.write(Bun.stdout, `${JSON.stringify({ answer: "taken" })}\n`);
  process.exit(0);
}
let child: number | undefined;
if (withChild === "with-child") {
  const sleeper = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  sleeper.unref();
  child = sleeper.pid;
}
await Bun.write(Bun.stdout, `${JSON.stringify({ answer: "taken", child })}\n`);
await new Promise<never>(() => undefined);
