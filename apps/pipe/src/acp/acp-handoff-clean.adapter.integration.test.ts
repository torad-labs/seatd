import { afterAll, expect, test } from "bun:test";
import { realPlaceOf } from "../adapters/host-files/real-place.adapter.ts";
import { controlLine } from "./_acp-fake.ts";
import { layFakeAgy, messagesGivenIn, removeAgyFolder } from "./_acp-fake-agy-control.adapter.ts";
import { endOwned, owning } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import { claudeProjectFolderOf } from "./acp-args.policy.ts";
import { compactionLinesOf } from "./acp-compaction.policy.ts";
import { linesOfBytes } from "./acp-files.adapter.ts";
import { ownUserLine } from "./acp-user-author.policy.ts";

afterAll(endOwned);

const MAIN_ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const SESSION_ID = "b6d25745-0000-4000-8000-000000000099";
const REMINDER_REPEAT = 180;
const SKILL_REPEAT = 200;
const PRE_TOKENS = 210_000;

function userTurn(uuid: string, content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "user", uuid, message: { role: "user", content }, ...extra });
}

function assistantTurn(uuid: string, text: string): string {
  return JSON.stringify({ type: "assistant", uuid, message: { role: "assistant", content: text } });
}

function buildBloatedTranscript(cwd: string): string {
  const owner = { sessionId: SESSION_ID, cwd, version: "2.1.330", entrypoint: "claude-desktop" };
  const hugeReminder = `<system-reminder>\n${"Linked sessions and memory context line.\n".repeat(REMINDER_REPEAT)}</system-reminder>`;
  const compaction = compactionLinesOf({
    owner,
    previousUuid: "a-0",
    boundaryUuid: "b-0",
    summaryUuid: "c-0",
    timestamp: "2026-12-29T05:25:00.000Z",
    summary: `${hugeReminder}\nCompacted summary: fixed the parser edge case.`,
    preTokens: PRE_TOKENS,
  });
  const toolResultTurn = {
    type: "user",
    uuid: "u-tool",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          ...Object.fromEntries([["tool_use_id", "tool-1"]]),
          content: "literal <system-reminder>keep tool output intact</system-reminder>",
        },
        { type: "text", text: hugeReminder },
      ],
    },
  };
  return [
    ...compaction,
    userTurn(
      "u-meta-caveat",
      "<local-command-caveat>DO NOT respond to local commands.</local-command-caveat>",
      {
        isMeta: true,
      },
    ),
    userTurn("u-meta-skill", "Expanded 12KB SKILL.md instructions ".repeat(SKILL_REPEAT), { isMeta: true }),
    userTurn("u-local-out", "<local-command-stdout>Set model to sonnet</local-command-stdout>"),
    userTurn("u-interrupted", "[Request interrupted by user for tool use]"),
    userTurn("u-sidechain", "Subagent internal prompt", { isSidechain: true }),
    userTurn("u-1", [
      { type: "text", text: hugeReminder },
      { type: "text", text: `${hugeReminder}\nInspect the switch controller and keep the worktree.` },
    ]),
    assistantTurn(
      "a-1",
      "Checked the switch controller; user rows carry <system-reminder> tags that must not leak.",
    ),
    JSON.stringify(toolResultTurn),
    JSON.stringify(
      ownUserLine("u-peer", {
        author: "peer",
        content: "<cross-session-message>PR #836 checks are green</cross-session-message>",
        origin: { kind: "peer", from: "local_child" },
      }),
    ),
    JSON.stringify(ownUserLine("u-wake", { author: "wakeup", content: "Scheduled check fired" })),
    userTurn("u-2", `${hugeReminder}\nNow verify the replacement launch flags.\n${hugeReminder}`),
    assistantTurn("a-2", "Ready to patch replacement flags."),
  ].join("\n");
}

async function runBridgeHandoff(): Promise<string> {
  const root = `/tmp/seatd-handoff-clean-${crypto.randomUUID()}`;
  try {
    const workDir = `${root}/work`;
    const configDir = `${root}/claude-config`;
    await Bun.$`mkdir -p ${workDir}`.quiet();
    const realWorkDir = realPlaceOf(workDir) ?? workDir;
    const agyBin = await layFakeAgy(root, { reply: "Clean handoff received." });
    const slug = claudeProjectFolderOf(realWorkDir);
    await Bun.write(
      `${configDir}/projects/${slug}/${SESSION_ID}.jsonl`,
      `${buildBloatedTranscript(realWorkDir)}\n`,
    );

    const baseEnv = runtimeEnvOf(root);
    const extraEnv = Object.fromEntries([["CLAUDE_CONFIG_DIR", configDir]]);
    const bridge = owning(
      Bun.spawn({
        cmd: [
          process.execPath,
          MAIN_ENTRY,
          "--agy",
          `--agy-bin=${agyBin}`,
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--model=claude-antigravity--gem-4-neon",
          `--resume=${SESSION_ID}`,
        ],
        cwd: realWorkDir,
        env: { ...baseEnv, ...extraEnv },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    bridge.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
    bridge.stdin.write(`${userTurn("u-live", "Continue cleanly")}\n`);
    await bridge.stdin.flush();
    for await (const line of linesOfBytes(bridge.stdout)) {
      if (line.includes('"type":"result"')) {
        break;
      }
    }
    await bridge.stdin.end();
    await bridge.exited;
    const messages = await messagesGivenIn(root);
    return messages.map((entry) => `${entry.told.join("\n")}\n${entry.text}`).join("\n");
  } finally {
    await removeAgyFolder(root);
  }
}

test("switching to seatd-pipe --agy strips reminder and meta bloat from the transcript handoff sent to agy", async () => {
  const sentToAgy = await runBridgeHandoff();

  expect(sentToAgy).toContain("Compacted summary: fixed the parser edge case.");
  expect(sentToAgy).toContain("User: Inspect the switch controller and keep the worktree.");
  expect(sentToAgy).toContain("User: Now verify the replacement launch flags.");
  expect(sentToAgy).toContain("PR #836 checks are green");
  expect(sentToAgy).toContain("User: Scheduled check fired");
  expect(sentToAgy).toContain("user rows carry <system-reminder> tags that must not leak.");
  expect(sentToAgy).toContain("literal <system-reminder>keep tool output intact</system-reminder>");
  expect(sentToAgy).toContain("Continue cleanly");
  expect(sentToAgy).not.toContain("The full ordered record, including tool results, is at");
  expect(sentToAgy).not.toContain("Linked sessions and memory context line.");
  expect(sentToAgy).not.toContain("DO NOT respond to local commands");
  expect(sentToAgy).not.toContain("Expanded 12KB SKILL.md");
  expect(sentToAgy).not.toContain("Set model to sonnet");
  expect(sentToAgy).not.toContain("Request interrupted by user");
  expect(sentToAgy).not.toContain("Subagent internal prompt");
});
