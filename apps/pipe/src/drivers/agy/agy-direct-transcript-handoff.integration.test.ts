import { afterAll, expect, test } from "bun:test";
import { claudeProjectFolderOf } from "../../acp/acp-args.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { FULL_TRANSCRIPT_NAME } from "../../adapters/agy-state/agy-paths.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { type OwnershipScene, scene } from "./_ownership-scene.adapter.ts";
import { validTools } from "./agy-direct-tool-config.policy.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const { join, mkdirSync, rmSync, temporary, writeFileSync }: typeof fixture = fixture;
const STEP_THREE = 3;
const STEP_FOUR = 4;
const sharedConfigDir: string = temporary("seatd-handoff-cfg-");
const previousConfigDir: string | undefined = Bun.env.CLAUDE_CONFIG_DIR;
Bun.env.CLAUDE_CONFIG_DIR = sharedConfigDir;

afterAll((): void => {
  Bun.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  rmSync(sharedConfigDir, { recursive: true, force: true });
});

function claudeLine(record: {
  readonly type: "user" | "assistant";
  readonly uuid: string;
  readonly text: string;
  readonly model?: string | undefined;
}): string {
  if (record.type === "user") {
    return `${JSON.stringify({
      type: "user",
      uuid: record.uuid,
      timestamp: "2027-01-02T18:20:00Z",
      message: { role: "user", content: record.text },
    })}\n`;
  }
  return `${JSON.stringify({
    type: "assistant",
    uuid: record.uuid,
    timestamp: "2027-01-02T18:21:00Z",
    message: {
      role: "assistant",
      model: record.model ?? "claude-fable-5-2",
      content: [{ type: "text", text: record.text }],
    },
  })}\n`;
}

function agyStepLine(
  stepIndex: number,
  kind: "USER_INPUT" | "PLANNER_RESPONSE" | "SYSTEM_MESSAGE",
  text: string,
): string {
  let source = "MODEL";
  if (kind === "USER_INPUT") {
    source = "USER_EXPLICIT";
  }
  return `${JSON.stringify(
    wireObject([
      ["step_index", stepIndex],
      ["type", kind],
      ["source", source],
      ["status", "DONE"],
      ["created_at", "2027-01-02T18:10:00Z"],
      ["content", text],
    ]),
  )}\n`;
}

function injectedTextsOf(steps: readonly JsonRecord[]): readonly string[] {
  return steps.flatMap((step) => {
    const text = stringField(recordField(step, "systemMessage"), "systemMessage");
    if (text === undefined) {
      return [];
    }
    return [text];
  });
}

async function invokePreInvocation(s: OwnershipScene, conversationId: string): Promise<readonly string[]> {
  const done = Promise.withResolvers<JsonRecord>();
  receiveHook(s.wall, {
    payload: { conversationId, hookEventName: "PreInvocation", stepIdx: 2 },
    gone: done.promise.then(() => undefined),
    answer: (hookReply: JsonRecord): void => done.resolve(hookReply),
  });
  const reply = await done.promise;
  return injectedTextsOf(arrayField(reply, "injectSteps").filter(isJsonRecord));
}

interface TranscriptPaths {
  readonly sessionId: string;
  readonly desktopPath: string;
  readonly agyPath: string;
}

function attachSessionFiles(s: OwnershipScene): TranscriptPaths {
  const sessionId = crypto.randomUUID();
  Object.assign(s.wall.options, { launch: { ...s.wall.options.launch, resume: sessionId } });
  Object.assign(s.wall.queries, { identity: { conversation: sessionId, model: undefined } });
  const claudeDir = join(sharedConfigDir, "projects", claudeProjectFolderOf(s.dir));
  const agyLogsDir = join(s.dir, "brain", sessionId, ".system_generated", "logs");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(agyLogsDir, { recursive: true });
  return {
    sessionId,
    desktopPath: join(claudeDir, `${sessionId}.jsonl`),
    agyPath: join(agyLogsDir, FULL_TRANSCRIPT_NAME),
  };
}

test("fresh cross-provider resume injects prior turns once without duplicating the current prompt", async () => {
  const s = scene();
  try {
    const { sessionId, desktopPath, agyPath } = attachSessionFiles(s);
    const fableUuid = crypto.randomUUID();
    writeFileSync(
      desktopPath,
      claudeLine({ type: "user", uuid: crypto.randomUUID(), text: "Explain the connector architecture" }) +
        claudeLine({ type: "assistant", uuid: fableUuid, text: "Fable analyzed the boundary." }) +
        claudeLine({ type: "user", uuid: crypto.randomUUID(), text: "Now implement it on Carbon" }),
    );
    const turnOne = agyStepLine(
      0,
      "USER_INPUT",
      "<USER_REQUEST>\nNow implement it on Carbon\n</USER_REQUEST>",
    );
    writeFileSync(agyPath, turnOne);

    const firstTexts = await invokePreInvocation(s, sessionId);
    expect(firstTexts).toHaveLength(1);
    expect(firstTexts[0]).toContain(`[Transcript from Claude Desktop (through ${fableUuid})]`);
    expect(firstTexts[0]).toContain("Fable analyzed the boundary.");
    expect(firstTexts[0]).not.toContain("Now implement it on Carbon");

    writeFileSync(
      agyPath,
      turnOne +
        agyStepLine(1, "SYSTEM_MESSAGE", firstTexts[0] ?? "") +
        agyStepLine(2, "PLANNER_RESPONSE", "Carbon completed step 1."),
    );
    expect(await invokePreInvocation(s, sessionId)).toEqual([]);
  } finally {
    await s.close();
  }
});

function seedMidSessionHistory(
  desktopPath: string,
  agyPath: string,
): { readonly fableLastUuid: string; readonly baseDesktop: string; readonly baseAgy: string } {
  const fableLastUuid = crypto.randomUUID();
  const baseDesktop =
    claudeLine({ type: "user", uuid: crypto.randomUUID(), text: "Early Neon prompt" }) +
    claudeLine({
      type: "assistant",
      uuid: crypto.randomUUID(),
      text: "Early Neon reply",
      model: "claude-antigravity--gem-4-neon",
    }) +
    claudeLine({ type: "user", uuid: crypto.randomUUID(), text: "Lender revert and fix connectors" }) +
    claudeLine({ type: "assistant", uuid: fableLastUuid, text: "Fable locked the stateless plan" }) +
    claudeLine({ type: "user", uuid: crypto.randomUUID(), text: "Land 912 and fix the transcript bug too" });
  const baseAgy =
    agyStepLine(0, "USER_INPUT", "<USER_REQUEST>\nEarly Neon prompt\n</USER_REQUEST>") +
    agyStepLine(1, "PLANNER_RESPONSE", "Early Neon reply") +
    agyStepLine(2, "USER_INPUT", "<USER_REQUEST>\nLand 912 and fix the transcript bug too\n</USER_REQUEST>");
  writeFileSync(desktopPath, baseDesktop);
  writeFileSync(agyPath, baseAgy);
  return { fableLastUuid, baseDesktop, baseAgy };
}

test("mid-session switch AGY -> Fable -> AGY -> Astra -> AGY injects only the intervening delta turns", async () => {
  const s = scene();
  try {
    const { sessionId, desktopPath, agyPath } = attachSessionFiles(s);
    const { fableLastUuid, baseDesktop, baseAgy } = seedMidSessionHistory(desktopPath, agyPath);
    const firstInjected = await invokePreInvocation(s, sessionId);
    expect(firstInjected).toHaveLength(1);
    expect(firstInjected[0]).toContain(`[Transcript from Claude Desktop (through ${fableLastUuid})]`);
    expect(firstInjected[0]).toContain("Lender revert and fix connectors");
    expect(firstInjected[0]).not.toContain("Early Neon prompt");
    expect(firstInjected[0]).not.toContain("Land 912 and fix the transcript bug too");

    writeFileSync(
      agyPath,
      baseAgy +
        agyStepLine(STEP_THREE, "SYSTEM_MESSAGE", firstInjected[0] ?? "") +
        agyStepLine(STEP_FOUR, "PLANNER_RESPONSE", "Carbon landed 912."),
    );
    expect(await invokePreInvocation(s, sessionId)).toEqual([]);

    const astraUuid = crypto.randomUUID();
    writeFileSync(
      desktopPath,
      baseDesktop +
        claudeLine({
          type: "assistant",
          uuid: crypto.randomUUID(),
          text: "Carbon landed 912.",
          model: "claude-antigravity--gem-4-carbon",
        }) +
        claudeLine({ type: "user", uuid: crypto.randomUUID(), text: "Astra check timing" }) +
        claudeLine({
          type: "assistant",
          uuid: astraUuid,
          text: "Astra verified video timing.",
          model: "claude-oai--6.3-astra",
        }) +
        claudeLine({ type: "user", uuid: crypto.randomUUID(), text: "Carbon ship it" }),
    );
    const thirdInjected = await invokePreInvocation(s, sessionId);
    expect(thirdInjected).toHaveLength(1);
    expect(thirdInjected[0]).toContain(`[Transcript from Claude Desktop (through ${astraUuid})]`);
    expect(thirdInjected[0]).toContain("Astra verified video timing.");
    expect(thirdInjected[0]).not.toContain("Fable locked the stateless plan");
    expect(thirdInjected[0]).not.toContain("Carbon ship it");
  } finally {
    await s.close();
  }
});

function sampleDesktopInitLine(): string {
  const initRequest = wireObject([
    ["subtype", "initialize"],
    ["agentSdkVersion", "0.3.360"],
    ["systemPromptSnapshot", true],
    ["systemPrompt", "Base prompt"],
    ["appendSystemPrompt", "Appended prompt"],
    [
      "hooks",
      wireObject([
        ["PreToolUse", [{ matcher: "*", hookCallbackIds: ["cb_1"] }]],
        ["Notification", []],
      ]),
    ],
    ["sdkMcpServers", ["ccd_turn", "ast-grep"]],
    ["sdkMcpServerManifests", {}],
    ["mcpServers", { "ext-exa": { type: "http", url: "https://example.invalid/exa" } }],
    [
      "managedSettings",
      { env: { [wireNames.enableToolSearch]: "force" }, availableModels: ["gem-4-carbon"] },
    ],
    ["disallowedTools", ["SubscribePR"]],
    ["workspaceTrust", true],
    ["skills", []],
  ]);
  return JSON.stringify(
    wireObject([
      ["type", "control_request"],
      ["request_id", "init-1"],
      ["request", initRequest],
    ]),
  );
}

test("Desktop initialize accepts external mcpServers, overlapping --mcp-config and emits mcp_servers_applied", async () => {
  const s = scene();
  try {
    const command = s.bound.send;
    expect(typeof command).toBe("function");
    Object.assign(s.wall, { opening: "busy" });
    expect(await s.bound.read(sampleDesktopInitLine())).toBe("busy");
    expect(
      validTools(
        {
          names: ["ccd_turn", "ast-grep"],
          manifests: {},
          external: [{ name: "ext-exa", type: "http", url: "https://example.invalid/exa", headers: [] }],
        },
        [JSON.stringify({ mcpServers: { "ast-grep": { type: "http", url: "http://127.0.0.1:3099/mcp" } } })],
      ),
    ).toBe(true);
    s.wall.observe({ kind: "ready", id: "init-1", model: "gemini-4-carbon-high", hasAppliedMcp: true });
    expect(
      s.frames.find(
        (frame) => frame.type === "control_response" && recordField(frame, "response")?.subtype === "success",
      ),
    ).toMatchObject({
      response: { [wireNames.requestId]: "init-1", response: { [wireNames.mcpServersApplied]: true } },
    });
  } finally {
    await s.close();
  }
});
