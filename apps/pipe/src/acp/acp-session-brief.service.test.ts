import { expect, test } from "bun:test";
import {
  ARGV,
  appendOf,
  callsOf,
  initLine,
  MODEL_IDS,
  missingFrom,
  plainAgy,
  promptTextOf,
  runLines,
  userLine,
} from "./_acp-brief-scene.ts";
import { controlLine, createSessionHarness } from "./_acp-fake.ts";
import type { AcpSessionDeps } from "./acp.types.ts";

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
  expect(appendOf(resumes[0])).toContain(
    "Tools of `ccd_session` to read before the first call: `list_start_targets`.",
  );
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
  expect(briefs.at(-1)).toContain("Tools of `ccd_view` to read before the first call: `show_pane`.");
  expect(missingFrom(briefs.at(-1))).toEqual([]);
  expect(promptTextOf(callsOf(agy, "session/prompt")[0])).toBe("Open the diff");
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
