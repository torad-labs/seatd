import { expect, test } from "../_linux-tests.ts";
import { longPath } from "../_long-path.ts";
import { createCgroupMembership } from "./cgroup-membership.adapter.ts";

/* A real program run from a folder too deep for the kernel to name, whose `/proc/<pid>/exe` cannot be read. */

test("a leader whose program's path is too long to be read is still placed by its record", async () => {
  const long = longPath();
  const program = `${long.folder}/bash`;
  await Bun.spawn(["cp", "--", Bun.which("bash") ?? "/bin/bash", program]).exited;
  const leader = Bun.spawn([program, "--norc", "-p", "-c", "read line"], { stdin: "pipe" });
  try {
    long.lengthen();
    const containment = { id: "seatd-spawn-elsewhere-1.scope", leader: leader.pid };
    expect(createCgroupMembership().membership(containment, leader.pid)).toBe("outside");
  } finally {
    leader.kill("SIGKILL");
    await leader.exited;
    long.remove();
  }
});
