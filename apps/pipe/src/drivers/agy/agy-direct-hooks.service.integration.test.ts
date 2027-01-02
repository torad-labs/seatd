import { afterAll, expect, test } from "bun:test";
import { endOwned, ownFolder, owning } from "../../acp/_acp-owned-processes.ts";
import { runtimeEnvOf } from "../../acp/_acp-reconnect-scene.ts";
import { parseJsonRecordLine } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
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
    if (event.kind === "ask" || event.kind === "opportunity") {
      decide(hooks, event.id);
    }
  });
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
        env: runtimeEnvOf(root),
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

test("one root hook preserves a single multipart message and excludes late C", async () => {
  const replies: string[] = [];
  const answer = await answerAt({ hookEventName: "PreInvocation" }, (hooks): void => {
    replies.push(hooks.steer(["A", "B", "B"]), hooks.steer(["C"]));
  });
  expect(replies).toEqual(["answered", "unavailable"]);
  expect(answer).toEqual({ injectSteps: [{ userMessage: "ABB" }] });
  const child = await answerAt(
    { hookEventName: "PreInvocation", rootConversationId: "parent" },
    (hooks): void => {
      hooks.steer(["C"]);
    },
  );
  expect(child).toEqual({});
});

test("a late permission never authorizes a sibling or replaces a cancelled verdict", async () => {
  const replies: string[] = [];
  const ask = { hookEventName: "PreToolUse", toolCall: { id: "a", name: "read_file", args: {} } };
  const answer = await answerAt(ask, (hooks, id): void => {
    replies.push(hooks.answer({ kind: "decision", verdict: "allow", id: "other" }));
    replies.push(
      hooks.answer({ kind: "cancel", id }),
      hooks.answer({ kind: "decision", verdict: "allow", id }),
    );
  });
  expect(replies).toEqual(["expired", "answered", "expired"]);
  expect(answer.decision).toBe("deny");
});
