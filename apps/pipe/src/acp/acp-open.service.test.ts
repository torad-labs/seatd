import { expect, test } from "bun:test";
import { createFakeAgy, createSessionHarness, ROSTER_RESULT } from "./_acp-fake.ts";
import type { AcpAnswer, AcpConnection, JsonRecord } from "./acp.types.ts";
import { openLiveAcpSession } from "./acp-open.service.ts";
import { sessionRecordLifetime } from "./acp-session-record-lifetime.service.ts";

/*
 * Behavioral tests for `openLiveAcpSession` + `applyInitialConfig`:
 * - `currentEffort` overrides `launch.effort` so runtime effort changes survive `agy` reopens, while omitting
 *   `currentEffort` falls back to `launch.effort`.
 * - If `agy` exits (`{ kind: "ended" }`) during any initial config RPC (`model`, `thought_level`, `session/set_mode`),
 *   the open fails cleanly, closes the dead connection, skips remaining config calls, and never emits `system init`.
 * - Config refusals (`{ kind: "refused" }`) log clearly without failing the open.
 */

const REFUSED_CODE = -32_602;

interface OpenAttemptOptions {
  readonly argv: readonly string[];
  readonly currentModel: string;
  readonly currentEffort?: string | undefined;
  readonly permissionMode: string;
  responder(method: string, params: JsonRecord): AcpAnswer;
}

interface OpenAttempt {
  readonly result: Awaited<ReturnType<typeof openLiveAcpSession>>;
  readonly calls: readonly { readonly method: string; readonly params: JsonRecord }[];
  readonly emitted: readonly JsonRecord[];
  readonly logs: readonly string[];
  isClosed(): boolean;
}

interface ConfigDeathPoint {
  readonly label: string;
  matches(method: string, params: JsonRecord): boolean;
  mustNotFollow(method: string, params: JsonRecord): boolean;
}

function openWithFake(options: OpenAttemptOptions): Promise<OpenAttempt> {
  const agy = createFakeAgy(
    (method: string, params: JsonRecord): AcpAnswer => options.responder(method, params),
  );
  let isClosed = false;
  const wrapped: AcpConnection = {
    ...agy.connection,
    lastWords: (): string => "child exited during config",
    close: (): void => {
      isClosed = true;
      agy.connection.close();
    },
  };
  const logs: string[] = [];
  const harness = createSessionHarness({ argv: options.argv, agy });
  const deps = {
    ...harness.deps,
    log: (line: string): void => {
      logs.push(line);
    },
    startAgy: (): Promise<{ readonly connection: AcpConnection | undefined; readonly reason: string }> =>
      Promise.resolve({ connection: wrapped, reason: "" }),
  };
  const sessionRecord = sessionRecordLifetime(deps.openSessionRecord("desktop-open-1"), "desktop-open-1");
  return openLiveAcpSession(deps, {
    sessionId: "desktop-open-1",
    hookEnv: {},
    acpServers: [],
    mcpFolderServers: [],
    serverNames: [],
    brief: () => undefined,
    mcp: { applied: [], toolsListedAt: () => undefined },
    currentModel: options.currentModel,
    currentEffort: options.currentEffort,
    permissionMode: options.permissionMode,
    sessionRecord,
    commands: () => [],
    onConnection: () => undefined,
  }).then((result) => ({
    result,
    calls: agy.calls,
    emitted: harness.emitted,
    logs,
    isClosed: (): boolean => isClosed,
  }));
}

function okResponder(method: string): AcpAnswer {
  if (method === "session/new" || method === "session/resume") {
    return { kind: "result", result: ROSTER_RESULT };
  }
  return { kind: "result", result: {} };
}

test("applies currentEffort over launch.effort on reopen, and defaults to launch.effort when omitted", async () => {
  const overridden = await openWithFake({
    argv: ["--effort=low"],
    currentModel: "claude-antigravity--gem-4-neon",
    currentEffort: "high",
    permissionMode: "default",
    responder: okResponder,
  });
  expect(overridden.result.live).toBeDefined();
  expect(
    overridden.calls.find(
      (call) => call.method === "session/set_config_option" && call.params.configId === "thought_level",
    )?.params,
  ).toMatchObject({ configId: "thought_level", value: "high" });

  const fallback = await openWithFake({
    argv: ["--effort=low"],
    currentModel: "claude-antigravity--gem-4-neon",
    permissionMode: "default",
    responder: okResponder,
  });
  expect(fallback.result.live).toBeDefined();
  expect(
    fallback.calls.find(
      (call) => call.method === "session/set_config_option" && call.params.configId === "thought_level",
    )?.params,
  ).toMatchObject({ configId: "thought_level", value: "low" });
});

test("fails open cleanly without emitting system init when agy dies during model, effort, or mode config", async () => {
  const deathPoints: readonly ConfigDeathPoint[] = [
    {
      label: "model",
      matches: (method: string, params: JsonRecord): boolean =>
        method === "session/set_config_option" && params.configId === "model",
      mustNotFollow: (method: string, params: JsonRecord): boolean =>
        method === "session/set_mode" ||
        (method === "session/set_config_option" && params.configId === "thought_level"),
    },
    {
      label: "thought_level",
      matches: (method: string, params: JsonRecord): boolean =>
        method === "session/set_config_option" && params.configId === "thought_level",
      mustNotFollow: (method: string): boolean => method === "session/set_mode",
    },
    {
      label: "permissionMode",
      matches: (method: string): boolean => method === "session/set_mode",
      mustNotFollow: (): boolean => false,
    },
  ];

  for (const point of deathPoints) {
    const attempt = await openWithFake({
      argv: ["--effort=medium"],
      currentModel: "claude-antigravity--gem-4-neon",
      currentEffort: "high",
      permissionMode: "bypassPermissions",
      responder: (method: string, params: JsonRecord): AcpAnswer => {
        if (point.matches(method, params)) {
          return { kind: "ended" };
        }
        return okResponder(method);
      },
    });
    expect(attempt.result.live).toBeUndefined();
    expect(attempt.result.unusableReason).toContain("child exited during config");
    expect(attempt.isClosed()).toBe(true);
    expect(attempt.emitted.filter((line) => line.type === "system")).toHaveLength(0);
    expect(attempt.calls.some((call) => point.mustNotFollow(call.method, call.params))).toBe(false);
  }
});

test("refused initial model and effort are logged but a refused permission mode prevents startup", async () => {
  const attempt = await openWithFake({
    argv: [],
    currentModel: "claude-antigravity--gem-4-neon",
    currentEffort: "max",
    permissionMode: "plan",
    responder: (method: string, params: JsonRecord): AcpAnswer => {
      if (method === "session/set_config_option" && params.configId === "model") {
        return { kind: "refused", code: REFUSED_CODE, message: "unknown model id" };
      }
      if (method === "session/set_config_option" && params.configId === "thought_level") {
        return { kind: "refused", code: REFUSED_CODE, message: "effort max unsupported" };
      }
      if (method === "session/set_mode") {
        return { kind: "refused", code: REFUSED_CODE, message: "plan mode unavailable" };
      }
      return okResponder(method);
    },
  });

  expect(attempt.result.live).toBeUndefined();
  expect(attempt.result.unusableReason).toContain("permission mode plan");
  expect(attempt.isClosed()).toBe(true);
  expect(attempt.logs.some((line) => line.includes("unknown model id"))).toBe(true);
  expect(attempt.logs.some((line) => line.includes("effort max unsupported"))).toBe(true);
  expect(attempt.logs.some((line) => line.includes("plan mode unavailable"))).toBe(true);
});
