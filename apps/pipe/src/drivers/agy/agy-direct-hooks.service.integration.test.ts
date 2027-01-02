import { afterAll, expect, test } from "bun:test";
import { endOwned, ownFolder, owning } from "../../acp/_acp-owned-processes.ts";
import { parseJsonRecordLine } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { homeEnv } from "../../adapters/host-files/_native-fixture.ts";
import { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { Observation } from "../../stream/operation.types.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

afterAll(endOwned);

const ASKED = /^asked /u;
const PIPE = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
async function answerAt(
  payload: JsonRecord,
  decide: (hooks: DirectHooks, id: string) => void,
): Promise<JsonRecord> {
  const root = `/tmp/sd-hook-${crypto.randomUUID()}`;
  ownFolder(root);
  const hooks = new DirectHooks((event: Observation): void => {
    if (event.kind === "review") {
      decide(hooks, event.id);
    }
  });
  hooks.cwd = root;
  const reviews = [{ matcher: "read_file", callback: "before" }];
  hooks.configure({ reviews, prompts: [], instructions: "", omitted: [] });
  const socket = listenForHooks(
    root,
    (waiting: Parameters<Parameters<typeof listenForHooks>[1]>[0]): void => {
      const run = hookRunOf(waiting);
      if (run === undefined) {
        waiting.answer({});
      } else {
        hooks.take(run);
      }
    },
  );
  try {
    const child = owning(
      Bun.spawn({
        cmd: [process.execPath, PIPE, "--acp-launch-hook", root, "--ask-session"],
        cwd: root,
        env: homeEnv(root),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    child.stdin.write(JSON.stringify({ conversationId: "root", ...payload }));
    await child.stdin.end();
    const out = await new Response(child.stdout).text();
    if ((await child.exited) !== 0) {
      throw new Error("the hook process failed");
    }
    return parseJsonRecordLine(out.replace(ASKED, "")) ?? {};
  } finally {
    hooks.close();
    socket.close();
  }
}

test("a late review never lets a sibling call through or replaces a cancelled verdict", async () => {
  const replies: string[] = [];
  const ask = { hookEventName: "PreToolUse", toolCall: { id: "a", name: "read_file", args: {} } };
  const answer = await answerAt(ask, (hooks, id): void => {
    replies.push(hooks.answer({ kind: "hostReply", result: {}, id: "other" }));
    replies.push(hooks.answer({ kind: "cancel", id }), hooks.answer({ kind: "hostReply", result: {}, id }));
  });
  expect(replies).toEqual(["expired", "answered", "expired"]);
  expect(answer.decision).toBe("deny");
});
