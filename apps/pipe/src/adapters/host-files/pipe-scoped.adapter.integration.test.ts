import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { ENTRY, env, parent, registered, send, sender, source } from "./_managed-launch.ts";

function scoped(root: string, program: readonly string[]): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const args = ["--managed-v2", `${root}/run`, "--name", sender, "--root", root, "--scoped"];
  return Bun.spawn([process.execPath, ENTRY, ...args, "--", ...program], {
    cwd: root,
    env: {
      ...env,
      [SEATD_VARIABLE.managedSource.current]: source,
      [SEATD_VARIABLE.managedAdapter.current]: "raw",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("a scoped socket enforces the current work even with an owner token", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const child = scoped(root, ["/bin/cat"]);
  try {
    writeFileSync(`${dir}.work`, JSON.stringify([source, "job:1"]), { mode: 0o600 });
    child.stdin.write(`${child.pid}:${source}`);
    child.stdin.end();
    const token = await registered(root);
    expect(await send(dir, token, { id: "none" })).toMatchObject({ reason: "forbidden" });
    expect(await send(dir, token, { workId: "job:1" })).toMatchObject({ outcome: "accepted" });
    writeFileSync(`${dir}.work`, JSON.stringify([source, "job:2"]));
    expect(await send(dir, token, { id: "late", workId: "job:1" })).toMatchObject({ reason: "forbidden" });
    expect(await send(dir, token, { id: "next", workId: "job:2" })).toMatchObject({ outcome: "accepted" });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["", "another-launch"])("a scoped launch requires its own admission: %s", async (reply) => {
  const root = parent();
  const dir = `${root}/run`;
  const marker = `${root}/started`;
  const child = scoped(root, ["/usr/bin/touch", marker]);
  try {
    child.stdin.write(reply);
    child.stdin.end();
    expect(await child.exited).not.toBe(0);
    expect(await new Response(child.stderr).text()).toContain("missing scoped launch admission");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(dir)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
