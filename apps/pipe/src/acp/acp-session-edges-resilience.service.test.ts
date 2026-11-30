import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, DiscoveredSkills, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { createTurnDrawer } from "./acp-turn.service.ts";

/*
 * Resilience tests for desktop commands, skill reload & resumed-turn expansion grace, transcript `parentUuid`
 * failure safety, and inbox cancel persistence ordering in `seatd-pipe --acp`.
 */

const SHORT_ROSTER_SETTLE_MS = 20;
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

test("reload_skills returns controlError on discovery failure and prepends skills refresh once when changed", async () => {
  const prompts: JsonRecord[] = [];
  const agy = createFakeAgy((method, params) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      prompts.push(params);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  let calls = 0;
  const discoverSkills = (): Promise<DiscoveredSkills> => {
    calls += 1;
    if (calls === 1) {
      return Promise.resolve({
        commands: [{ name: "alpha", description: "Alpha", hint: "", body: "Alpha body." }],
        skillNames: ["alpha"],
      });
    }
    if (calls === 2) {
      return Promise.reject(new Error("permission denied"));
    }
    return Promise.resolve({
      commands: [{ name: "beta", description: "Beta", hint: "", body: "Beta body." }],
      skillNames: ["beta"],
    });
  };
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, discoverSkills }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(controlLine("reload-fail", { subtype: "reload_skills" }));
  await waitUntil(() => findControlReply(harness.emitted, "reload-fail") !== undefined);
  stdin.push(controlLine("reload-ok", { subtype: "reload_skills" }));
  await waitUntil(() => findControlReply(harness.emitted, "reload-ok") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First after reload" } });
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second after reload" } });
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "reload-fail")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("permission denied") },
  });
  expect(JSON.stringify(prompts[0])).toContain("<skills_refreshed>");
  expect(JSON.stringify(prompts[0])).toContain("beta");
  expect(JSON.stringify(prompts[1])).not.toContain("<skills_refreshed>");
});

test("resumed session expands local Claude skill reliably on turn 1 after bounded roster settle grace", async () => {
  const prompts: JsonRecord[] = [];
  const agy = createFakeAgy((method, params) => {
    if (method === "session/resume") {
      return { kind: "result", result: { ...ROSTER_RESULT, sessionId: "resumed-1" } };
    }
    if (method === "session/prompt") {
      prompts.push(params);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: ["--resume=resumed-1", "--model=claude-antigravity--gem-4-neon"],
    agy,
  });
  const discoverSkills = (): Promise<DiscoveredSkills> =>
    Promise.resolve({
      commands: [{ name: "audit", description: "Audit", hint: "", body: "Run audit on $ARGUMENTS." }],
      skillNames: ["audit"],
    });
  const stdin = createLineStream();
  const running = runAcpSession(
    { ...harness.deps, discoverSkills, rosterSettleMs: SHORT_ROSTER_SETTLE_MS },
    stdin.iterable,
  );
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "/audit src/a.ts" } });
  stdin.end();
  await running;

  expect(JSON.stringify(prompts[0])).toContain("Run audit on src/a.ts.");
});

test("does not advance drawer parentUuid when transcript appendLine fails", async () => {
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
  drawer.setParentUuid("seed-parent");
  await drawer.persistUser("failed-uuid", { role: "user", content: "one" }).catch((error: unknown) => {
    expect(String(error)).toContain("ENOSPC");
  });
  expect(drawer.parentUuid).toBe("seed-parent");
  await drawer.persistUser("ok-uuid", { role: "user", content: "two" });
  expect(drawer.parentUuid).toBe("ok-uuid");
  expect(JSON.parse(written[0] ?? "{}")).toMatchObject({ uuid: "ok-uuid", parentUuid: "seed-parent" });
});

test("cancel_async_message keeps queued inbox entry when withdrawal persistence fails", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const prompts: JsonRecord[] = [];
  const agy = createFakeAgy((method, params) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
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
    message: { role: "user", content: "Keep me" },
  });
  stdin.push(
    controlLine(
      "cancel-fail",
      wireObject([
        ["subtype", "cancel_async_message"],
        ["message_uuid", "u-inbox"],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "cancel-fail") !== undefined);
  firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "cancel-fail")).toMatchObject({ response: { subtype: "error" } });
  expect(prompts).toHaveLength(2);
  expect(JSON.stringify(prompts[1])).toContain("Keep me");
});
