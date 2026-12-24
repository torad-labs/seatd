import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { askOf } from "./_acp-fake-connection.ts";
import {
  type ApprovalWorld,
  completeMcp,
  INPUT,
  openWorld,
  reply,
  requests,
  SERVER,
} from "./_acp-start-approval.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * A one-time approval `agy` obtained for a start-session call belongs to the turn it was asked in. A call `agy` never
 * made then cannot spend it later: a later turn's identical call asks Desktop again.
 */

function askAgy(world: ApprovalWorld): void {
  world.agy.emit(
    askOf({
      toolCallId: "start-place",
      name: "call_mcp_tool",
      rawInput: wireObject([
        ["ServerName", SERVER],
        ["ToolName", "start_session"],
        ["Arguments", INPUT],
      ]),
    }),
  );
}

function resultsIn(emitted: readonly JsonRecord[]): number {
  return emitted.filter((line) => line.type === "result").length;
}

/** Lets the pending call finish whichever way it went, so a wrong path cannot hold the fixture open. */
function release(world: ApprovalWorld, cardsBefore: number): void {
  const [forwarded] = requests(world.emitted, "mcp_message");
  if (forwarded !== undefined) {
    completeMcp(world, forwarded);
    return;
  }
  world.stdin.push(reply(requests(world.emitted, "can_use_tool")[cardsBefore], { behavior: "deny" }));
}

test("an approval granted in one turn cannot run the same launch in a later turn", async () => {
  const world = await openWorld();
  try {
    askAgy(world);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    world.stdin.push(
      reply(requests(world.emitted, "can_use_tool")[0], { behavior: "allow", updatedInput: INPUT }),
    );
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toEqual({ id: "start-place", decision: "allow" });

    // `agy` never makes the call it was allowed; the turn ends.
    world.endTurn();
    await waitUntil(() => resultsIn(world.emitted) === 1);
    world.stdin.push({ type: "user", uuid: "later", message: { role: "user", content: "Carry on" } });
    await waitUntil(() => world.agy.calls.filter((call) => call.method === "prompt").length === 2);

    const calling = world.call();
    await waitUntil(
      () =>
        requests(world.emitted, "can_use_tool").length + requests(world.emitted, "mcp_message").length > 1,
    );
    release(world, 1);
    expect(await calling).toMatchObject({ result: { isError: true } });
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(2);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("a repeated Desktop allow answers agy's permission request once", async () => {
  const world = await openWorld();
  try {
    askAgy(world);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    const [card] = requests(world.emitted, "can_use_tool");
    world.stdin.push(reply(card, { behavior: "deny", message: "No" }));
    world.stdin.push(reply(card, { behavior: "allow", updatedInput: INPUT }));
    // Desktop's lines are read in order: once this one is answered, both replies were handled.
    world.stdin.push(controlLine("after", { subtype: "mcp_status" }));
    await waitUntil(() => findControlReply(world.emitted, "after") !== undefined);
    // The deny decided the card; the late allow banks nothing for the call that follows.
    expect(world.driverAnswer()).toEqual({
      id: "start-place",
      decision: "refuse",
      text: "The user did not allow this call, so it was not run. No",
    });
    const calling = world.call();
    await waitUntil(
      () =>
        requests(world.emitted, "can_use_tool").length + requests(world.emitted, "mcp_message").length > 1,
    );
    release(world, 1);
    expect(await calling).toMatchObject({ result: { isError: true } });
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});
