import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { type CodexEventsWorld, launchCodexWorld, resultsOf, userLine } from "./_codex-events-world.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";

/*
 * What Desktop's permission mode does to a Codex thread: the sandbox it opens in, the sandbox a later turn moves it
 * to after the mode changes, and which approvals are answered without a prompt.
 */

const SECOND_TURN = 2;

interface PermissionWorld extends CodexEventsWorld {
  readonly codex: FakeRpc;
  turnStarts(): readonly JsonRecord[];
  finishTurn(): void;
}

const TURN_COMPLETED: JsonRecord = {
  jsonrpc: "2.0",
  method: "turn/completed",
  params: { turn: { id: "turn-1", status: "completed" } },
};

/** The user's Codex config as `config/read` reports it: a workspace sandbox with the network and one more root. */
const USER_CONFIG: JsonRecord = JSON.parse(
  '{"sandbox_workspace_write": {"network_access": true, "writable_roots": ["/data/cache"]}}',
);

function fakeCodex(): FakeRpc {
  return createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "config/read") {
      return { kind: "result", result: { config: USER_CONFIG } };
    }
    return { kind: "result", result: { turn: { id: "turn-1" } } };
  });
}

function startCodexIn(mode: string): PermissionWorld {
  const codex = fakeCodex();
  const world = launchCodexWorld([codex], [], {
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", `--permission-mode=${mode}`]),
  });
  world.stdin.push(userLine("u-1", "Look around"));
  return {
    ...world,
    codex,
    turnStarts: () => codex.calls.filter((call) => call.method === "turn/start").map((call) => call.params),
    finishTurn: (): void => codex.emit(TURN_COMPLETED),
  };
}

function asksDesktop(world: PermissionWorld): boolean {
  return world.emitted.some(
    (line) => stringField(recordField(line, "request"), "subtype") === "can_use_tool",
  );
}

async function askApproval(world: PermissionWorld): Promise<void> {
  await waitUntil(() => world.turnStarts().length === 1);
  world.codex.emit({
    jsonrpc: "2.0",
    id: "approval",
    method: "item/commandExecution/requestApproval",
    params: { itemId: "tool-1", command: "rm -rf build" },
  });
  await waitUntil(() => world.codex.replies.length > 0 || asksDesktop(world));
}

async function endSession(world: PermissionWorld): Promise<void> {
  world.finishTurn();
  world.stdin.end();
  await world.running;
}

test("plan mode opens a read-only thread and declines execution without a prompt", async () => {
  const world = startCodexIn("plan");
  await askApproval(world);
  await endSession(world);
  expect(resultsOf(world)).toHaveLength(1);
  expect(world.codex.replies).toEqual([{ id: "approval", result: { decision: "decline" } }]);
  expect(asksDesktop(world)).toBe(false);

  const opened = world.codex.calls.find((call) => call.method === "thread/start")?.params;
  expect(opened?.sandbox).toBe("read-only");
  expect(opened?.approvalPolicy).toBe("on-request");
  expect(world.turnStarts()[0]?.sandboxPolicy).toBeUndefined();
});

test("bypass accepts without prompting, then leaving it restores workspace access on the next turn", async () => {
  const world = startCodexIn("bypassPermissions");
  await askApproval(world);
  expect(world.codex.replies).toEqual([{ id: "approval", result: { decision: "accept" } }]);
  expect(asksDesktop(world)).toBe(false);
  world.finishTurn();
  await waitUntil(() => resultsOf(world).length === 1);
  world.stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "default" }));
  await waitUntil(() => findControlReply(world.emitted, "mode-1") !== undefined);
  world.stdin.push(userLine("u-2", "Go on"));
  await waitUntil(() => world.turnStarts().length === SECOND_TURN);
  world.finishTurn();
  await waitUntil(() => resultsOf(world).length === SECOND_TURN);
  world.stdin.push(userLine("u-3", "And again"));
  await waitUntil(() => world.turnStarts().length > SECOND_TURN);
  world.finishTurn();
  await waitUntil(() => resultsOf(world).length > SECOND_TURN);
  world.stdin.end();
  await world.running;

  expect(world.codex.calls.find((call) => call.method === "thread/start")?.params.sandbox).toBe(
    "danger-full-access",
  );
  const [first, second, third] = world.turnStarts();
  expect(first?.sandboxPolicy).toBeUndefined();
  // The workspace sandbox comes back as the user configured it, not as the strict default.
  expect(second?.approvalPolicy).toBe("on-request");
  expect(second?.sandboxPolicy).toEqual({
    type: "workspaceWrite",
    networkAccess: true,
    writableRoots: ["/data/cache"],
  });
  // The thread is in the workspace sandbox now, so the turn after sends no move.
  expect(third?.sandboxPolicy).toBeUndefined();
});
