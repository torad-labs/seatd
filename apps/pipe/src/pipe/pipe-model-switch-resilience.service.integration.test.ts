import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, SCOPE, until } from "./_pipe-scene.ts";
import { cliArgv, REPLAY_ID_PREFIX, switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import {
  BRIEF,
  DESKTOP_SESSION,
  INITIALIZE,
  NEW_INIT,
  OLD_INIT,
  PLAIN_ARGS,
  SESSION_ID,
  SET_TRANSLATOR,
  summaryOf,
  TRANSLATOR_MODEL,
} from "./_pipe-turn-scene.ts";
import { isPlainRecord, stringProperty } from "./pipe-child-seats.policy.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * Integration tests for model-switch resilience (Astra #2, Audit #1, Audit #2):
 * - stop signal arriving mid-switch aborts replacement launch and settles cleanly;
 * - failed replacement rolls back to previous program and keeps the live session running;
 * - failed rollback settles cleanly without deadlock;
 * - post-swap stdin write failure settles cleanly without deadlock;
 * - initialize and post-init control state replay with synthetic request_ids whose responses are absorbed.
 */

const SIGTERM_EXIT = 143;
const REPLACEMENT_FAIL_EXIT = 4;
const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;
const REPLAYED_CONTROL_COUNT = 8;
const TOTAL_REPLAYED_AND_SET_MODEL = 9;
const REQUEST_ID_KEY = "request_id";
const POST_INIT_CONTROLS = [
  '{"type":"control_request","request_id":"rules","request":{"subtype":"apply_flag_settings","settings":{"permissions":{"deny":["mcp__ccd_session__start_session"]}}}}',
  '{"type":"control_request","request_id":"ask","request":{"subtype":"apply_flag_settings","settings":{"permissions":{"ask":["mcp__ccd_session__start_session"]}}}}',
  '{"type":"control_request","request_id":"other","request":{"subtype":"apply_flag_settings","settings":{"permissions":{"allow":["Read"]}}}}',
  '{"type":"control_request","request_id":"flag-1","request":{"subtype":"apply_flag_settings","settings":{"effortLevel":"high"}}}',
  '{"type":"control_request","request_id":"mcp-1","request":{"subtype":"mcp_set_servers","sdkMcpServers":["ccd_turn"]}}',
  '{"type":"control_request","request_id":"think-1","request":{"subtype":"set_max_thinking_tokens","max_thinking_tokens":8192}}',
  '{"type":"control_request","request_id":"cwd-1","request":{"subtype":"set_cwd","cwd":"/repo/sub"}}',
] as const;

function parseSentFrames(raw: string): Record<string, unknown>[] {
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line): unknown => JSON.parse(line))
    .filter(isPlainRecord);
}

function controlResponse(requestId: string): string {
  return JSON.stringify({
    type: "control_response",
    response: Object.fromEntries([
      ["subtype", "success"],
      ["request_id", requestId],
      ["response", {}],
    ]),
  });
}

test("a stop signal arriving mid-switch aborts replacement launch and ends cleanly with the signal exit", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    let deliverSignal: ((signal: string) => void) | undefined;
    const stopOld = Promise.withResolvers<void>();
    host.onStart((proc) => proc.moveTo(SCOPE));
    host.onSignal((proc, signal) => {
      if (signal === "SIGTERM") {
        void stopOld.promise
          .then(() => proc.end({ code: undefined, signal: "SIGTERM" }))
          .catch((error: unknown) => reportError(error));
      }
    });
    const runDeps = {
      ...deps,
      onSignal: (forward: (signal: string) => void): void => {
        deliverSignal = forward;
      },
    };
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), runDeps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started[0]?.signals.includes("SIGTERM") === true, "swap stopping old child");
    deliverSignal?.("SIGTERM");
    stopOld.resolve();

    expect(await running).toBe(SIGTERM_EXIT);
    expect(host.started).toHaveLength(1);
  });
});

test("rolls back to the previous program when starting the replacement fails, keeping the session alive", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.onStart((proc, index) => {
      if (index === 1) {
        proc.end({ code: REPLACEMENT_FAIL_EXIT, signal: undefined });
        return;
      }
      proc.moveTo(SCOPE);
    });
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    host.started[0]?.say(OLD_INIT);
    await until(() => desktop.seen().length === 1, "old init seen");

    host.send(`${SET_TRANSLATOR}\n${BRIEF}\n`);
    await until(() => host.started.length === THIRD_LAUNCH, "rolled back to previous program");
    const [, , rolledBack] = host.started;
    expect(rolledBack?.argv).toContain(PROGRAM);
    expect(rolledBack?.argv).toContain("claude-fable-5-2");
    await until(
      () => rolledBack?.read?.join("").includes(BRIEF) === true,
      "subsequent turn reached rollback",
    );
    expect(rolledBack?.read?.join("")).not.toContain(TRANSLATOR_MODEL);
    await until(
      () => desktop.seen().some((line) => summaryOf(line) === "control_response error r1"),
      "Desktop received error for failed set_model",
    );

    rolledBack?.say(OLD_INIT);
    rolledBack?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("settles cleanly without deadlock when both replacement and rollback fail to start", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    let launches = 0;
    const failingDeps = {
      ...deps,
      start: (
        argv: readonly string[],
        options: Parameters<typeof deps.start>[1],
      ): ReturnType<typeof deps.start> => {
        launches += 1;
        if (launches > 1) {
          throw new Error("ENOENT: spawn failed");
        }
        return deps.start(argv, options);
      },
    };
    const desktop = asDesktop(failingDeps, {
      session: DESKTOP_SESSION,
      bridge: pipeBindings.process.desktop,
    });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");

    host.send(`${SET_TRANSLATOR}\n`);
    expect(await running).toBe(SIGTERM_EXIT);
    expect(launches).toBe(THIRD_LAUNCH);
    expect(desktop.seen().map(summaryOf)).toContain("control_response error r1");
  });
});

test("settles cleanly without deadlock when writing replayed init to replacement fails post-swap", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    let launches = 0;
    const brokenInputDeps = {
      ...deps,
      start: (
        argv: readonly string[],
        options: Parameters<typeof deps.start>[1],
      ): ReturnType<typeof deps.start> => {
        launches += 1;
        const child = deps.start(argv, options);
        if (launches === SECOND_LAUNCH) {
          return {
            ...child,
            input: {
              write: (): Promise<void> => Promise.reject(new Error("EPIPE post-swap")),
              end: (): void => undefined,
            },
          };
        }
        return child;
      },
    };
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), brokenInputDeps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");

    host.send(`${SET_TRANSLATOR}\n`);
    expect(await running).toBe(SIGTERM_EXIT);
  });
});

test("replays initialize and post-init control state with synthetic request_ids and absorbs their responses", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    first?.say(OLD_INIT);
    host.send(`${POST_INIT_CONTROLS.join("\n")}\n`);
    await until(() => first?.read?.join("").includes('"cwd-1"') === true, "post-init controls sent to first");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "swapped to translator");
    const [, translator] = host.started;
    await until(
      () => parseSentFrames(translator?.read?.join("") ?? "").length === TOTAL_REPLAYED_AND_SET_MODEL,
      "replayed init + 7 post-init controls + set_model reached translator",
    );

    const sentLines = parseSentFrames(translator?.read?.join("") ?? "");
    expect(sentLines[1]?.request).toEqual({
      subtype: "apply_flag_settings",
      settings: { permissions: { deny: ["mcp__ccd_session__start_session"] } },
    });
    expect(sentLines[2]?.request).toEqual({
      subtype: "apply_flag_settings",
      settings: { permissions: { ask: ["mcp__ccd_session__start_session"] } },
    });
    expect(sentLines[4]?.request).toEqual({
      subtype: "apply_flag_settings",
      settings: { effortLevel: "high" },
    });
    const replayedIds = sentLines
      .slice(0, REPLAYED_CONTROL_COUNT)
      .map((frame) => stringProperty(frame, REQUEST_ID_KEY) ?? "");
    expect(replayedIds).toHaveLength(REPLAYED_CONTROL_COUNT);
    for (const syntheticId of replayedIds) {
      expect(syntheticId.startsWith(REPLAY_ID_PREFIX)).toBe(true);
    }
    expect(new Set(replayedIds).size).toBe(REPLAYED_CONTROL_COUNT);
    expect(stringProperty(sentLines[REPLAYED_CONTROL_COUNT], REQUEST_ID_KEY)).toBe("r1");

    for (const syntheticId of replayedIds) {
      translator?.say(controlResponse(syntheticId));
    }
    translator?.say(controlResponse("r1"));
    translator?.say(NEW_INIT);
    await until(() => desktop.seen().includes(NEW_INIT), "translator output reached Desktop");

    const seen = desktop.seen();
    for (const syntheticId of replayedIds) {
      expect(seen.some((line) => line.includes(syntheticId))).toBe(false);
    }
    expect(seen.map(summaryOf)).toContain("control_response success r1");
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test.each([false, true])(
  "a rejected grant never reaches native Claude (initialized: %s)",
  async (initialized) => {
    const setPlain =
      '{"type":"control_request","request_id":"r2","request":{"subtype":"set_model","model":"claude-sonnet-4-6"}}';
    const args = [
      `--stands-in-for=${PROGRAM}`,
      "--input-format",
      "stream-json",
      `--model=${TRANSLATOR_MODEL}`,
    ];
    await inScene({ pipeSpawn: switchPlan(TRANSLATOR, args) }, async ({ daemon, host, deps }) => {
      wireHost(host);
      if (initialized) {
        host.send(`${INITIALIZE}\n`);
      }
      const running = runPipe(cliArgv(daemon.root, TRANSLATOR, args), deps);
      await until(() => daemon.reports().length === 1, "translator started");
      const [first] = host.started;
      if (first !== undefined) {
        host.setSessionId(first.pid, SESSION_ID);
      }
      const refused =
        '{"type":"control_request","request_id":"rejected","request":{"subtype":"apply_flag_settings","settings":{"permissions":{"allow":["Read"]}}}}';
      host.send(`${refused}\n`);
      await until(
        () => first?.read?.join("").includes(refused) === true,
        "permission write reached translator",
      );
      first?.say(
        '{"type":"control_response","response":{"request_id":"rejected","subtype":"error","error":"unsupported_request"}}',
      );
      host.send(`${setPlain}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, "swapped back to plain program");
      const [, plain] = host.started;
      await until(() => plain?.read?.join("").includes(setPlain) === true, "native switch received");
      expect(plain?.read?.join("")).not.toContain('"allow":["Read"]');
      plain?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
  },
);
