import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { createTurnDrawer } from "./acp-turn.service.ts";

/*
 * Resilience tests for desktop commands, transcript `parentUuid`
 * failure safety, and inbox cancel persistence ordering in `seatd-pipe --agy`.
 */

const CLOCK_START = 1_700_000_000_000;

test("rename_session writes custom-title before live open and returns controlError when appendLine fails", async () => {
  const agy = createFakeAgy(() => ({ kind: "result", result: {} }));
  const harness = createSessionHarness({ argv: ["--session-id=pre-open-1"], agy });
  const baseOpenTranscript = harness.deps.openTranscript;
  const deps = {
    ...harness.deps,
    openTranscript: (sessionId: string) => {
      const store = baseOpenTranscript(sessionId);
      return {
        ...store,
        appendLine: (line: string, options?: { readonly isRequired?: boolean }): Promise<void> => {
          if (line.includes("Will fail")) {
            return Promise.reject(new Error("disk full"));
          }
          return store.appendLine(line, options);
        },
      };
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("rename-ok", { subtype: "rename_session", title: "Before open" }));
  await waitUntil(() => findControlReply(harness.emitted, "rename-ok") !== undefined);
  stdin.push(controlLine("rename-err", { subtype: "rename_session", title: "Will fail" }));
  await waitUntil(() => findControlReply(harness.emitted, "rename-err") !== undefined);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "rename-ok")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "rename-err")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("disk full") },
  });
  expect(harness.transcriptLines.map((line) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({ type: "custom-title", customTitle: "Before open", sessionId: "pre-open-1" }),
  );
});

test("a place saved names the last row the transcript holds: none a failed append lost, and one still on its way", async () => {
  const written: string[] = [];
  let attempts = 0;
  let seq = 0;
  const drawer = createTurnDrawer({
    owner: { sessionId: "s-1", cwd: "/repo", version: "2.1.0", entrypoint: "claude-desktop" },
    parentSessionId: "agy-1",
    now: () => CLOCK_START,
    uuid: () => {
      seq += 1;
      return `id-${seq}`;
    },
    writeLine: (): void => undefined,
    log: (): void => undefined,
    transcript: {
      readExisting: () => Promise.resolve(undefined),
      appendLine: (line: string): Promise<void> => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(new Error("ENOSPC"));
        }
        written.push(line);
        return Promise.resolve();
      },
    },
  });
  // The place a delivery cursor is given, each time one is saved: the last row the transcript holds by then.
  const places: (string | null)[] = [];
  const savePlace = (): void =>
    drawer.savePlace((place: string | null): Promise<void> => {
      places.push(place);
      return Promise.resolve();
    });
  drawer.setParentUuid("seed-parent");
  const failed = drawer.persistUser("failed-uuid", { role: "user", content: "one" });
  // Asked while the row is on its way, and again once it is known lost: both are given the row before it.
  savePlace();
  await failed.catch((error: unknown) => {
    expect(String(error)).toContain("ENOSPC");
  });
  savePlace();
  const kept = drawer.persistUser("ok-uuid", { role: "user", content: "two" });
  // Asked in the tick the row is queued, it is given that row, and never the one before it.
  savePlace();
  await kept;
  await drawer.flushTranscript();
  expect(places).toEqual(["seed-parent", "seed-parent", "ok-uuid"]);
  expect(JSON.parse(written[0] ?? "{}")).toMatchObject({ uuid: "ok-uuid", parentUuid: "seed-parent" });
});

test("cancel_async_message keeps queued inbox entry when withdrawal persistence fails", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const prompts: JsonRecord[] = [];
  const agy = createFakeAgy((method, params) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      prompts.push(params);
      if (prompts.length === 1) {
        return firstPrompt.promise;
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const baseOpenTranscript = harness.deps.openTranscript;
  const deps = {
    ...harness.deps,
    openTranscript: (sessionId: string) => {
      const store = baseOpenTranscript(sessionId);
      return {
        ...store,
        appendLine: (line: string, options?: { readonly isRequired?: boolean }): Promise<void> => {
          if (line.includes("cleared_on_cancel")) {
            return Promise.reject(new Error("readonly fs"));
          }
          return store.appendLine(line, options);
        },
      };
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First" } });
  await waitUntil(() => prompts.length === 1);
  stdin.push({
    type: "user",
    uuid: "u-inbox",
    seatdInbox: true,
    priority: "later",
    message: { role: "user", content: "Keep me" },
  });
  const cancel = { subtype: "cancel_async_message", ...wireObject([["message_uuid", "u-inbox"]]) };
  stdin.push(controlLine("cancel-fail", cancel));
  await waitUntil(() => findControlReply(harness.emitted, "cancel-fail") !== undefined);
  firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "cancel-fail")).toMatchObject({ response: { subtype: "error" } });
  expect(prompts).toHaveLength(2);
  expect(JSON.stringify(prompts[1])).toContain("Keep me");
});
