import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { ACP_LAUNCH_HOOK_FLAG } from "../pipe/pipe-model-launch.policy.ts";
import { layFakeAgy, removeAgyFolder } from "./_acp-fake-agy-control.adapter.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned, ownChild } from "./_acp-owned-processes.ts";
import { endingOf, waitUntil } from "./_acp-wait.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * How a test removes the folder its stand-in `agy` ran in (`removeAgyFolder`). A hook that `agy` asked goes on after
 * `agy` has ended, as when a translator is stopped in the middle of a turn, and writes in the folder. Removed under
 * it, the folder is not empty when its turn comes, and the removal fails a test that had passed.
 */

afterAll(endOwned);

test("a folder is removed only once a hook its agy left running has ended", async () => {
  const root = `/tmp/seatd-acp-agy-folder-${crypto.randomUUID()}`;
  const agy = await layFakeAgy(root, {});
  // Its command line is that of the translator's own hook. It ends a moment after the `agy` that asked it.
  const command = [
    `: ${ACP_LAUNCH_HOOK_FLAG} ${root}`,
    `echo $$ > ${root}/hook.part && mv ${root}/hook.part ${root}/hook`,
    "while kill -0 $PPID 2>/dev/null; do sleep 0.02; done",
    "sleep 0.2",
  ].join("; ");
  const hooks = wireObject([["PreInvocation", [{ type: "command", command }]]]);
  await Bun.write(`${root}/session/.agents/hooks.json`, JSON.stringify({ hooks }));
  const child = Bun.spawn([agy, "--add-dir", `${root}/session`], {
    env: Object.fromEntries([
      ["HOME", root],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ]),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  ownChild(child);
  child.stdin.write(`${JSON.stringify({ message: { content: [{ text: "hello" }] } })}\n`);
  await child.stdin.flush();
  await waitUntil(() => peerPathExists(`${root}/hook`), "the hook running", { ending: endingOf(child) });
  const hook = Number(await Bun.file(`${root}/hook`).text());

  await removeAgyFolder(root);
  expect(isProcessRunning(hook)).toBe(false);
  expect(peerPathExists(root)).toBe(false);
});
