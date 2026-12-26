import { expect, test } from "bun:test";
import { createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import type { AcpSessionDeps, AgentAnswer, AgyConnection, JsonRecord } from "./acp.types.ts";
import { openLiveAcpSession } from "./acp-open.service.ts";
import { sessionRecordLifetime } from "./acp-session-record-lifetime.service.ts";

/*
 * What an open of `agy` asks of it, and what is left when `agy` does not open:
 * - It asks for the effort the session holds (`currentEffort`), so runtime effort changes survive `agy` reopens, and
 *   for none when the session holds none, not the launch's.
 * - An `agy` that exits or refuses what it is started with fails the open: its dead connection is closed and Desktop
 *   is never shown a session, which would run something other than what was chosen. The person is told why, and asked
 *   to sign in only when `agy` says that it has no account.
 */

interface OpenAttemptOptions {
  readonly argv: readonly string[];
  readonly currentEffort?: string | undefined;
  /** What `agy` wrote last before it ended. */
  readonly lastWords?: string;
  /** What `agy` says to being opened; it opens unless given. */
  readonly answer?: AgentAnswer;
  /** Why `agy` lists no models; it lists them unless given. */
  readonly rosterFailure?: string;
}

interface OpenAttempt {
  readonly result: Awaited<ReturnType<typeof openLiveAcpSession>>;
  readonly calls: readonly { readonly method: string; readonly params: JsonRecord }[];
  readonly emitted: readonly JsonRecord[];
  isClosed(): boolean;
}

async function openWithFake(options: OpenAttemptOptions): Promise<OpenAttempt> {
  const agy = createFakeAgy(() => options.answer ?? { kind: "result", result: ROSTER_RESULT });
  let isClosed = false;
  const connection: AgyConnection = {
    ...agy.connection,
    lastWords: (): string => options.lastWords ?? "",
    close: (): void => {
      isClosed = true;
      agy.connection.close();
    },
  };
  const harness = createSessionHarness({ argv: options.argv, agy });
  const { rosterFailure } = options;
  const deps: AcpSessionDeps = {
    ...harness.deps,
    startAgy: () => ({ connection, reason: "" }),
    ...(rosterFailure !== undefined && { readAgyRoster: () => Promise.reject(new Error(rosterFailure)) }),
  };
  const result = await openLiveAcpSession(deps, {
    sessionId: "desktop-open-1",
    hookEnv: {},
    mcpFolderServers: [],
    serverNames: [],
    startSettings: () => ({}),
    cwd: () => "/workspace/project",
    brief: () => undefined,
    toGive: (): ReadonlySet<string> => new Set(),
    mcp: { applied: [], toolsListedAt: () => undefined },
    currentModel: "claude-antigravity--gem-4-neon",
    currentEffort: options.currentEffort,
    permissionMode: "default",
    sessionRecord: sessionRecordLifetime(deps.openSessionRecord("desktop-open-1"), "desktop-open-1"),
    commands: () => [],
    onConnection: () => undefined,
  });
  return { result, calls: agy.calls, emitted: harness.emitted, isClosed: (): boolean => isClosed };
}

test("an open asks agy for the model and effort the session holds, over the launch's, and for no effort when it holds none", async () => {
  const overridden = await openWithFake({ argv: ["--effort=low"], currentEffort: "high" });
  expect(overridden.result.live).toBeDefined();
  expect(overridden.calls).toEqual([{ method: "open", params: { model: "gemini-4-neon", effort: "high" } }]);

  // A session that holds no effort (agy refused the one it had) is not asked for the launch's again at a reopen.
  const holdingNone = await openWithFake({ argv: ["--effort=low"] });
  expect(holdingNone.result.live).toBeDefined();
  expect(holdingNone.calls).toEqual([{ method: "open", params: { model: "gemini-4-neon" } }]);
});

const SIGN_IN = "signed in";

const FAILED_OPENS = [
  {
    fate: "refuses the model",
    opened: { answer: { kind: "refused", message: "unsupported model" }, lastWords: "" },
    reason: "unsupported model",
    isAskedToSignIn: false,
  },
  {
    fate: "dies as it opens, saying nothing",
    opened: { answer: { kind: "ended" }, lastWords: "" },
    reason: "killed or it crashed",
    isAskedToSignIn: false,
  },
  {
    fate: "dies as it opens, saying why",
    opened: { answer: { kind: "ended" }, lastWords: "disk full" },
    reason: "disk full",
    isAskedToSignIn: false,
  },
  {
    fate: "waits in vain for a sign-in as it opens",
    opened: { answer: { kind: "refused", message: "authentication failed or timed out" }, lastWords: "" },
    reason: "authentication failed or timed out",
    isAskedToSignIn: true,
  },
  {
    fate: "lists no models for want of an account",
    opened: {
      rosterFailure:
        "agy listed no models: Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.",
    },
    reason: "Please sign in",
    isAskedToSignIn: true,
  },
  {
    fate: "is killed as it lists its models",
    opened: { rosterFailure: "agy listed no models: agy was killed (SIGKILL)" },
    reason: "killed",
    isAskedToSignIn: false,
  },
] as const;

test("an agy that refuses the model, dies as it opens or lists no models fails the open, is closed, and Desktop is shown no session", async () => {
  for (const { fate, opened, reason, isAskedToSignIn } of FAILED_OPENS) {
    const attempt = await openWithFake({ argv: [], currentEffort: "high", ...opened });
    expect(attempt.result.live, fate).toBeUndefined();
    expect(attempt.result.unusableReason, fate).toContain(reason);
    expect(attempt.isClosed(), fate).toBe(true);
    expect(
      attempt.emitted.filter((line) => line.type === "system"),
      fate,
    ).toHaveLength(0);
    expect(attempt.result.unusableReason?.includes(SIGN_IN), fate).toBe(isAskedToSignIn);
  }
});
