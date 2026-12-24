import { expect, test } from "bun:test";
import { ADOPTION_BOOM, ARGON, adoptingDeps, loseAgy, NEON, refusedWith } from "./_acp-adopt-helpers.ts";
import { letSessionRun, scriptedAgy, startingInTurn, turnResults, userLine } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { type FakeAgy, ROSTER_SESSION_ID } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpMcpServer, AcpSessionDeps } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Regression tests for rollback when post-open adoption throws (`acp-session-adopt.service.ts`):
 * - an undelivered resume handoff is preserved across retry, and turns that arrive while adoption fails ride the
 *   retry too, because the delivery cursor (`sessionMap.lastSyncedUuid`) advances only once adoption succeeds;
 * - an MCP registration write error during post-open resync does not poison `mcpRefreshChain` for later opens;
 * - a cleanup error (such as `connection.close()` throwing) does not abort state rollback or hide the original error;
 * - a configuration change arriving while adoption is still pending waits for adoption to settle.
 */

function turnLine(uuid: string, content: string): string {
  return JSON.stringify({ type: "user", uuid, message: { role: "user", content } });
}

/** A resumed session whose transcript holds a turn its `agy` conversation was never told of. */
function resumedHarness(first: FakeAgy): {
  readonly transcriptRef: { current: string };
  readonly harness: ReturnType<typeof createSessionHarness>;
} {
  const transcriptRef = {
    current: [turnLine("u-old", "Old turn"), turnLine("u-missed", "UNSENT_TURN_CONTEXT")].join("\n"),
  };
  const mapping = { agySessionId: ROSTER_SESSION_ID, lastSyncedUuid: "u-old", hasPinnedServers: false };
  const harness = createSessionHarness({
    argv: [`--model=${NEON}`, "--resume=desk-1"],
    agy: first,
    existingTranscriptRef: transcriptRef,
    initialMappings: new Map([["desk-1", mapping]]),
  });
  return { transcriptRef, harness };
}

test("a turn appended during the failed adoption rides the retry: A and B reach agy exactly once, in order", async () => {
  const first = scriptedAgy();
  const second = scriptedAgy();
  const { transcriptRef, harness } = resumedHarness(first);
  const stdin = createLineStream();
  const deps = adoptingDeps(startingInTurn(harness, [first, second]));
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  // The cursor did not advance: the failed adoption left the map where it was, and wrote nothing.
  expect(harness.sessionMappings.get("desk-1")?.lastSyncedUuid).toBe("u-old");
  expect(harness.sessionMapWrites).toEqual([]);
  // A's delivery did not happen: append turn B to the transcript, then send a message, which opens the retry.
  transcriptRef.current = [transcriptRef.current, turnLine("u-behind", "A newer turn B")].join("\n");
  stdin.push(userLine("u-next"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(refusedWith(ADOPTION_BOOM));
  const promptCall = second.calls.find((call) => call.method === "prompt");
  const told = JSON.stringify(promptCall?.params);
  const aIndex = told.indexOf("UNSENT_TURN_CONTEXT");
  const bIndex = told.indexOf("A newer turn B");
  expect(aIndex).toBeGreaterThanOrEqual(0);
  expect(bIndex).toBeGreaterThanOrEqual(0);
  expect(aIndex).toBeLessThan(bIndex);
  expect(told.indexOf("UNSENT_TURN_CONTEXT", aIndex + 1)).toBe(-1);
  expect(told.indexOf("A newer turn B", bIndex + 1)).toBe(-1);
  // The retry published the transcript-end cursor at adoption; the turn's own writes advanced it afterwards.
  const adoptionWrites = harness.sessionMapWrites.filter(
    (write) => write.mapping.lastSyncedUuid === "u-behind",
  );
  expect(adoptionWrites).toHaveLength(1);
  expect(harness.sessionMapWrites.at(-1)?.mapping.lastSyncedUuid).not.toBe("u-behind");
});

test("an undelivered resume handoff survives a failed adoption and reaches the retried agy", async () => {
  const first = scriptedAgy();
  const second = scriptedAgy();
  const { harness } = resumedHarness(first);
  const stdin = createLineStream();
  const deps = adoptingDeps(startingInTurn(harness, [first, second]));
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(userLine("u-next"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(refusedWith(ADOPTION_BOOM));
  const promptCall = second.calls.find((call) => call.method === "prompt");
  expect(promptCall?.params.context).toEqual([expect.stringContaining("UNSENT_TURN_CONTEXT")]);
});

test("an MCP resync failure during post-open adoption does not poison subsequent opens", async () => {
  const opened = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const first = scriptedAgy();
  const second = scriptedAgy({ openHeld: opened.promise });
  const third = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const starting = startingInTurn(harness, [first, second, third]);
  let failures = 1;
  const deps: AcpSessionDeps = {
    ...starting,
    // A reconnect reads `agy`'s own config first, so an `agy` lost meanwhile is opened again for it.
    readOwnMcpServers: async () => {
      reading.resolve();
      await read.promise;
      return [];
    },
    agyRegistration: {
      write: (servers: readonly AcpMcpServer[]): void => {
        if (servers.length > 0 && failures > 0) {
          failures -= 1;
          throw new Error("mcp resync failed");
        }
        starting.agyRegistration.write(servers);
      },
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(controlLine("reconnect-1", { subtype: "mcp_reconnect" }));
  await reading.promise;
  await loseAgy(harness, first);
  read.resolve();
  await waitUntil(() => second.calls.some((call) => call.method === "reopen"), "second open");
  stdin.push(controlLine("mcp-1", { subtype: "mcp_set_servers", sdkMcpServers: ["alpha"] }));
  await letSessionRun();
  opened.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "reconnect-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "reconnect-1")).toMatchObject(refusedWith("mcp resync failed"));
  expect(turnResults(harness.emitted).map((line) => stringField(line, "subtype"))).toEqual(["success"]);
  expect(harness.registrations.at(-1)?.map((server) => server.name)).toEqual(["alpha"]);
});

test("a cleanup error during rollback still clears live state, restores the model, and preserves the original error", async () => {
  const first = scriptedAgy();
  const raw = scriptedAgy();
  const second: FakeAgy = {
    ...raw,
    connection: {
      ...raw.connection,
      close: (): void => {
        raw.connection.close();
        throw new Error("close exploded");
      },
    },
  };
  const third = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const deps = adoptingDeps(startingInTurn(harness, [first, second, third]), { nth: 2 });
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(refusedWith(ADOPTION_BOOM));
  expect(findControlReply(harness.emitted, "settings-1")).toMatchObject(refusedWith(ADOPTION_BOOM));
  expect(third.calls.find((call) => call.method === "reopen")?.params.model).toBe("gemini-4-neon");
});

test("a model change sent while adoption is pending waits for adoption to settle and is not undone by rollback", async () => {
  const held = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const first = scriptedAgy();
  const second = scriptedAgy();
  const harness = createSessionHarness({ argv: [], agy: first });
  const stdin = createLineStream();
  const deps = adoptingDeps(startingInTurn(harness, [first, second]), {
    held: held.promise,
    onReached: reached.resolve,
  });
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await reached.promise;
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await letSessionRun();
  const repliedBeforeAdoptionSettled = findControlReply(harness.emitted, "model-1") !== undefined;
  held.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined);
  stdin.end();
  await running;

  expect(repliedBeforeAdoptionSettled).toBe(false);
  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(refusedWith(ADOPTION_BOOM));
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({ response: { subtype: "success" } });
  const applied = recordField(
    recordField(recordField(findControlReply(harness.emitted, "settings-1"), "response"), "response"),
    "applied",
  );
  expect(stringField(applied, "model")).toBe(ARGON);
  expect(second.calls[0]).toMatchObject({ method: "open", params: { model: "gemini-4-argon" } });
});
