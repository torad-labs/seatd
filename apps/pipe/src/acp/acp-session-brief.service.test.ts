import { expect, test } from "bun:test";
import {
  ARGV,
  appendOf,
  callsOf,
  initLine,
  MODEL_IDS,
  missingFrom,
  NATIVE_HELLO,
  plainAgy,
  promptTextOf,
  runLines,
  userLine,
} from "./_acp-brief-scene.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionDeps } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What a Gemini session in Claude Desktop is told, end to end over a fake `agy`: Desktop's whole system prompt, each
 * server's instructions and its always-loaded tools whole, and the model ids Desktop accepts, on a new session and
 * on a resumed one alike, again whenever it changes, and a model list that could not be had said, never silent. How
 * its servers reach `agy` is in `acp-session-mcp-folder.service.test.ts`.
 */

test("a new session is given Desktop's whole prompt, server instructions, always-loaded tools and model ids on a resume", async () => {
  const agy = plainAgy();
  const harness = createSessionHarness({ argv: ARGV, agy });
  await runLines({ ...harness.deps, desktopModelIds: MODEL_IDS }, [initLine()]);

  // An append given at session/new could never be corrected, so the new session carries none.
  expect(callsOf(agy, "session/new")).toHaveLength(1);
  expect(callsOf(agy, "session/new")[0]).not.toHaveProperty("_meta");
  const resumes = callsOf(agy, "session/resume");
  expect(resumes).toHaveLength(1);
  expect(resumes[0]?.sessionId).toBe("agy-sess-1");
  expect(missingFrom(appendOf(resumes[0]))).toEqual([]);
  expect(appendOf(resumes[0])).toContain("Other tools of `ccd_session`: `list_start_targets`.");
});

test("a resumed session's resume carries the same whole brief, since a resume without one clears it", async () => {
  const agy = plainAgy();
  const harness = createSessionHarness({ argv: ["--resume=agy-sess-1", ...ARGV], agy });
  await runLines({ ...harness.deps, desktopModelIds: MODEL_IDS }, [initLine()]);

  expect(callsOf(agy, "session/new")).toHaveLength(0);
  const resumes = callsOf(agy, "session/resume");
  expect(resumes).toHaveLength(1);
  expect(missingFrom(appendOf(resumes[0]))).toEqual([]);
});

test("an agent that takes no appended system prompt gets the whole brief with its first prompt, and once", async () => {
  const agy = plainAgy({});
  const harness = createSessionHarness({ argv: ARGV, agy });
  await runLines({ ...harness.deps, desktopModelIds: MODEL_IDS }, [
    initLine(),
    userLine("u-1", "First question"),
    userLine("u-2", "Second question"),
  ]);

  expect(callsOf(agy, "session/resume")).toHaveLength(0);
  const [first, second] = callsOf(agy, "session/prompt").map(promptTextOf);
  expect(first).toContain("<bridge_instructions>");
  expect(missingFrom(first)).toEqual([]);
  expect(first).toContain("First question");
  expect(second).not.toContain("<bridge_instructions>");
  expect(second).not.toContain("Desktop system law alpha.");
  // What the person sees and what the transcript keeps is what they typed.
  expect(JSON.stringify(harness.transcriptLines)).not.toContain("Desktop system law alpha.");
});

test("when Desktop's servers change, the resume that hands them over carries the brief as it now is", async () => {
  const agy = plainAgy();
  const harness = createSessionHarness({ argv: ARGV, agy });
  await runLines({ ...harness.deps, desktopModelIds: MODEL_IDS }, [
    initLine(),
    controlLine("set-1", { subtype: "mcp_set_servers", sdkMcpServers: ["ccd_session", "ccd_view"] }),
    userLine("u-1", "Open the diff"),
  ]);

  const briefs = callsOf(agy, "session/resume").map(appendOf);
  expect(briefs[0]).not.toContain("### Server `ccd_view`");
  expect(briefs.at(-1)).toContain("### Server `ccd_view`");
  expect(briefs.at(-1)).toContain("Other tools of `ccd_view`: `show_pane`.");
  expect(missingFrom(briefs.at(-1))).toEqual([]);
  expect(promptTextOf(callsOf(agy, "session/prompt")[0])).toBe("Open the diff");
});

/** How long the turn is given to send its prompt while the server change is still being applied. */
const TURN_HEAD_START_MS = 40;

test("a turn that starts while a server change is being applied waits for it, so agy is given one whole brief", async () => {
  const applied = Promise.withResolvers<void>();
  let isApplied = false;
  let wasPromptedEarly = false;
  const agy = createFakeAgy(async (method, _params, self): Promise<AcpAnswer> => {
    if (method === "initialize") {
      return { kind: "result", result: NATIVE_HELLO };
    }
    if (method === "session/prompt") {
      wasPromptedEarly ||= !isApplied;
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    // The first resume gives the new session its brief; the second hands over the changed servers.
    if (method === "session/resume" && callsOf(self, "session/resume").length > 1) {
      await applied.promise;
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ARGV, agy });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, desktopModelIds: MODEL_IDS }, stdin.iterable);
  stdin.push(initLine());
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "the init reply");
  stdin.push(
    controlLine("set-1", { subtype: "mcp_set_servers", sdkMcpServers: ["ccd_session", "ccd_view"] }),
  );
  await waitUntil(() => callsOf(agy, "session/resume").length > 1, "the change's resume");
  stdin.push(userLine("u-1", "Open the diff"));
  await waitUntil(() => harness.records.some((record) => record.isBusy), "the turn's start");
  await Bun.sleep(TURN_HEAD_START_MS);
  isApplied = true;
  applied.resolve();
  stdin.end();
  await running;

  expect(wasPromptedEarly).toBe(false);
  expect(promptTextOf(callsOf(agy, "session/prompt")[0])).toBe("Open the diff");
  expect(appendOf(callsOf(agy, "session/resume").at(-1))).toContain("### Server `ccd_view`");
});

test("a model list that could not be had is said in the brief with its reason, and Desktop's own list is not asked of the gateway", async () => {
  const failing = plainAgy();
  const harness = createSessionHarness({ argv: ARGV, agy: failing });
  let asked = 0;
  const readGatewayModels: AcpSessionDeps["readGatewayModels"] = () => {
    asked += 1;
    return Promise.resolve({ kind: "none", reason: "the gateway answered HTTP 400" });
  };
  await runLines({ ...harness.deps, readGatewayModels }, [initLine()]);

  const brief = appendOf(callsOf(failing, "session/resume")[0]);
  expect(brief).toContain(
    "No list of model ids reached this session: Claude Desktop passed none, and the gateway answered HTTP 400.",
  );
  expect(brief).toContain("leave `model` out so the session inherits, and say that you did");
  expect(asked).toBe(1);

  const listed = plainAgy();
  const other = createSessionHarness({ argv: ARGV, agy: listed });
  await runLines({ ...other.deps, desktopModelIds: MODEL_IDS, readGatewayModels }, [initLine()]);
  expect(asked).toBe(1);
});
