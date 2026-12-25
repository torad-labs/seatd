import { expect, test } from "bun:test";
import {
  ARGV,
  callsOf,
  contextOf,
  initLine,
  MODEL_IDS,
  missingFrom,
  plainAgy,
  promptTextOf,
  runLines,
  userLine,
} from "./_acp-brief-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What a Gemini session in Claude Desktop is told, end to end over a fake `agy`: Desktop's whole system prompt, each
 * server's instructions and its always-loaded tools whole, and the model ids Desktop accepts, on a new session and
 * on a resumed one alike, again whenever it changes, never as the person's words, and a model list that could not be
 * had said, never silent. How its servers reach `agy` is in `acp-session-mcp-folder.service.test.ts`.
 */

test("a new or resumed session is given Desktop's whole prompt, server instructions, always-loaded tools and model ids", async () => {
  for (const [kind, argv, agySessionId] of [
    ["new", ARGV, undefined],
    ["resumed", ["--resume=claude-sess-1", ...ARGV], "agy-sess-1"],
  ] as const) {
    const agy = plainAgy();
    const mapping = { agySessionId: "agy-sess-1", lastSyncedUuid: null, hasPinnedServers: false };
    const initialMappings = new Map([["claude-sess-1", mapping]]);
    const harness = createSessionHarness({ argv, agy, initialMappings });
    await runLines({ ...harness.deps, desktopModelIds: MODEL_IDS }, [initLine()]);

    expect(callsOf(agy, "reopen")[0]?.sessionId, kind).toBe(agySessionId);
    expect(missingFrom(agy.briefs[0]), kind).toEqual([]);
    expect(agy.briefs[0], kind).toContain(
      "Tools of `ccd_session` to read before the first call: `list_start_targets`.",
    );
  }
});

test("the brief is no part of what the person says, nor of what the transcript keeps", async () => {
  const agy = plainAgy();
  const harness = createSessionHarness({ argv: ARGV, agy });
  await runLines({ ...harness.deps, desktopModelIds: MODEL_IDS }, [
    initLine(),
    userLine("u-1", "First question"),
    userLine("u-2", "Second question"),
  ]);

  const prompts = callsOf(agy, "prompt");
  expect(prompts.map(promptTextOf)).toEqual(["First question", "Second question"]);
  expect(prompts.map(contextOf)).toEqual(["", ""]);
  expect(missingFrom(agy.briefs.at(-1))).toEqual([]);
  expect(JSON.stringify(harness.transcriptLines)).not.toContain("Desktop system law alpha.");
});

test("a server Desktop turns off and on again is still in the brief with its tools", async () => {
  const agy = plainAgy();
  const harness = createSessionHarness({ argv: ARGV, agy });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, desktopModelIds: MODEL_IDS }, stdin.iterable);
  stdin.push(initLine());
  // `agy` lists the server's tools with its first message, and only then.
  stdin.push(userLine("u-1", "Hello"));
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.push(controlLine("off", { subtype: "mcp_set_servers", servers: {} }));
  // As Desktop adds a server back: by name, saying nothing ahead of its tools.
  const back = Object.fromEntries([["ccd_session", { type: "sdk", name: "ccd_session" }]]);
  stdin.push(controlLine("on", { subtype: "mcp_set_servers", servers: back }));
  await waitUntil(() => findControlReply(harness.emitted, "on") !== undefined);
  stdin.push(userLine("u-2", "Start a session"));
  stdin.end();
  await running;

  const [_atOpen, _withFirst, withSecond] = agy.briefs;
  expect(withSecond).toContain("Tools of `ccd_session` to read before the first call: `list_start_targets`.");
});

test("when Desktop's servers change, the next message goes with the brief as it now is", async () => {
  const agy = plainAgy();
  const harness = createSessionHarness({ argv: ARGV, agy });
  await runLines({ ...harness.deps, desktopModelIds: MODEL_IDS }, [
    initLine(),
    controlLine("set-1", { subtype: "mcp_set_servers", sdkMcpServers: ["ccd_session", "ccd_view"] }),
    userLine("u-1", "Open the diff"),
  ]);

  expect(agy.briefs[0]).not.toContain("### Server `ccd_view`");
  expect(agy.briefs.at(-1)).toContain("### Server `ccd_view`");
  expect(agy.briefs.at(-1)).toContain("Tools of `ccd_view` to read before the first call: `show_pane`.");
  expect(missingFrom(agy.briefs.at(-1))).toEqual([]);
  expect(promptTextOf(callsOf(agy, "prompt")[0])).toBe("Open the diff");
});

/** How long the turn is given to send its prompt while the server change is still being applied. */
const TURN_HEAD_START_MS = 40;

test("a turn that starts while a server change is being applied waits for it, so agy is given one whole brief", async () => {
  const applying = Promise.withResolvers<void>();
  const applied = Promise.withResolvers<void>();
  const agy = plainAgy();
  const harness = createSessionHarness({ argv: ARGV, agy });
  const deps: AcpSessionDeps = {
    ...harness.deps,
    desktopModelIds: MODEL_IDS,
    // `agy`'s own config is read again as the change is applied.
    readOwnMcpServers: async () => {
      applying.resolve();
      await applied.promise;
      return [];
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(initLine());
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "the init reply");
  stdin.push(
    controlLine("set-1", { subtype: "mcp_set_servers", sdkMcpServers: ["ccd_session", "ccd_view"] }),
  );
  await applying.promise;
  stdin.push(userLine("u-1", "Open the diff"));
  await waitUntil(() => harness.records.some((record) => record.isBusy), "the turn's start");
  await Bun.sleep(TURN_HEAD_START_MS);
  const promptsBefore = callsOf(agy, "prompt").length;
  applied.resolve();
  stdin.end();
  await running;

  expect(promptsBefore).toBe(0);
  expect(promptTextOf(callsOf(agy, "prompt")[0])).toBe("Open the diff");
  expect(agy.briefs.at(-1)).toContain("### Server `ccd_view`");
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

  const [brief] = failing.briefs;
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
