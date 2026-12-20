import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine } from "./_acp-fake.ts";
import { ownChild } from "./_acp-owned-processes.ts";
import { agentOf } from "./_acp-peer-crash-agent.ts";
import {
  inboxKeyPath,
  peerMessage,
  receivePeerReceipt,
  sendPeerLines,
  validPeerAuth,
} from "./_acp-peer-scene.ts";
import { type Ending, endingOf, waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "./acp-json.policy.ts";
import { bodyOfPrompt } from "./acp-prompt-read-match.policy.ts";

/*
 * The scene the crash-and-reopen cases share: a real `seatd-pipe --acp` steering a peer message into a foreground
 * tool and answering `delivered`, killed before the tool's result so the message's own user line was never written,
 * and a second bridge opening the conversation again whichever way a case asks for.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** The runtime this scene spawns the bridge on, as `_remote-ssh-fixture.ts` reaches it. */
const RUNTIME: string = Bun.argv[0] ?? "bun";
const SESSION = "crash-1";
const AGY = "agy-1";
const TOOL_ID = "foreground-build";
const PEER_TEXT = "the cache is stale";
const INSTRUCTION = "run the build";
/** Each case spawns two real bridges and a scripted agent, which the default per-test deadline does not cover. */
const CRASH_TEST_MS = 30_000;
const AFTER_STEER = "a-after-steer";

/**
 * The bridge on its default agent, `agy` (the one that steers a running turn), here the script first on PATH. The
 * script reads no MCP folder, so the bridge is told to keep its servers on ACP and sends no notice to connect them.
 */
function translator(root: string, args: readonly string[]): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const child = Bun.spawn({
    cmd: [RUNTIME, PIPE, "--acp", "--acp-mcp-folder=off", ...args],
    cwd: `${root}/project`,
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["PATH", `${root}/bin:${Bun.env.PATH ?? "/usr/bin:/bin"}`],
    ]),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // Owned in the statement that starts it: a test the runner gives up on still has its bridge ended.
  ownChild(child);
  return child;
}

/** What the bridge has written to Desktop, and what ends a wait on it: the bridge having exited, with what it said. */
function said(child: Bun.Subprocess<"pipe", "pipe", "pipe">): { text(): string; readonly ending: Ending } {
  const chunks: string[] = [];
  const reading = (async (): Promise<void> => {
    for await (const chunk of child.stdout) {
      chunks.push(new TextDecoder().decode(chunk));
    }
  })().catch((error: unknown) => {
    reportError(error);
  });
  // A line the bridge wrote just before it exited is in `text()` before the wait says it never saw it.
  return { text: (): string => chunks.join(""), ending: endingOf(child, { readers: [reading] }) };
}

async function ended(child: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await child.exited;
  }
}

/** Runs the first bridge until a peer message it steered into the open tool is answered, then kills it; the answer. */
async function answeredThenKilled(
  root: string,
  agyLog: string | undefined,
  peerText: string,
): Promise<JsonRecord> {
  const args = [`--session-id=${SESSION}`];
  if (agyLog === undefined) {
    args.push("--agy-reads=off");
  }
  const first = translator(root, args);
  const out = said(first);
  const socket = `${root}/cc-socks/${first.pid}.sock`;
  const key = inboxKeyPath(`${root}/.claude`, first.pid, socket);
  let sender: Awaited<ReturnType<typeof receivePeerReceipt>> | undefined;
  try {
    // The receipt comes back to a socket beside the bridge's own, so it listens once the bridge made that folder.
    await waitUntil(() => peerPathExists(key), "the bridge's key", { ending: out.ending });
    sender = await receivePeerReceipt(root, { ending: out.ending });
    first.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
    first.stdin.write(
      `${JSON.stringify({ type: "user", message: { role: "user", content: INSTRUCTION } })}\n`,
    );
    await waitUntil(() => out.text().includes(TOOL_ID), "the foreground tool", { ending: out.ending });
    await sendPeerLines(socket, [await validPeerAuth(key), peerMessage(root, "peer-1", peerText), ""]);
    const receipt = await sender.receipt;
    await waitUntil(() => peerPathExists(`${root}/steered`), "the steer reaching the agent", {
      ending: out.ending,
    });
    if (agyLog !== undefined) {
      await logReadWhileToolOpen(root, agyLog, out.ending);
    }
    // A crash: the tool never ends, so the peer's own user line is never written.
    first.kill("SIGKILL");
    await first.exited;
    return receipt;
  } finally {
    sender?.close();
    await ended(first);
  }
}

/** A crashed session: its folder, and the receipt the peer's sender was given before the bridge was killed. */
interface CrashedSession {
  readonly root: string;
  readonly receipt: JsonRecord;
}

async function logReadWhileToolOpen(root: string, agyLog: string, ending: Ending): Promise<void> {
  const transcript = await transcriptOf(root);
  const uuid = await peerUuidOf(transcript);
  // Each read holds its whole prompt's text, as a real `agy` writes it: the instruction's, then the peer message's.
  const given = (await Bun.file(`${root}/given`).text()).split("\n").filter((line) => line !== "");
  const steps = given.map((line) => {
    const prompt = arrayField(recordField(parseJsonRecordLine(line), "params"), "prompt");
    const content = `<USER_REQUEST>\n${bodyOfPrompt(prompt.filter(isJsonRecord))}\n</USER_REQUEST>`;
    return JSON.stringify({ type: "USER_INPUT", content });
  });
  await Bun.$`printf '%s\n' ${steps} >> ${agyLog}`.quiet();
  await waitUntil(
    async () => {
      const jsonl = await Bun.file(transcript).text();
      return jsonl.split("\n").some((line) => {
        const record = parseJsonRecordLine(line);
        return record?.commandUuid === uuid && record.reason === "absorbed_mid_turn";
      });
    },
    "the bridge recording agy's read while the foreground tool is open",
    { ending },
  );
}

async function crashedSession(options?: {
  readonly hasNativeRead?: boolean;
  readonly peerText?: string;
}): Promise<CrashedSession> {
  const root = (await Bun.$`mktemp -d /tmp/acpp.XXXXXX`.quiet().text()).trim();
  await Bun.write(`${root}/bin/agy`, agentOf(root, { agy: AGY, toolId: TOOL_ID }));
  await Bun.$`mkdir -p ${root}/project && chmod 700 ${root}/bin/agy`.quiet();
  let agyLog: string | undefined;
  if (options?.hasNativeRead === true) {
    agyLog = `${fixtureBrainOf(root)}/${AGY}/.system_generated/logs/transcript.jsonl`;
    await Bun.write(agyLog, "");
  }
  try {
    return { root, receipt: await answeredThenKilled(root, agyLog, options?.peerText ?? PEER_TEXT) };
  } catch (error) {
    await Bun.$`rm -rf ${root}`.quiet();
    throw error;
  }
}

function mapPathOf(root: string): string {
  return `${root}/.claude/sessions/acp-map-${SESSION}.json`;
}

async function transcriptOf(root: string): Promise<string> {
  return (await Bun.$`ls ${root}/.claude/projects/*/${SESSION}.jsonl`.quiet().text()).trim();
}

/**
 * What a reply flush during the crashed turn leaves behind: `agy` wrote something after reading the steered message,
 * so the cursor stands past the message's `dequeue` and a delta taken from it cannot carry the message. Only a line
 * `agy` wrote can move the cursor there, since a queue record carries no uuid of its own.
 */
async function cursorPastTheSteer(root: string): Promise<void> {
  const after = {
    type: "assistant",
    uuid: AFTER_STEER,
    message: { role: "assistant", content: "Still building." },
  };
  await Bun.$`printf '%s\n' ${JSON.stringify(after)} >> ${await transcriptOf(root)}`.quiet();
  await Bun.write(mapPathOf(root), JSON.stringify({ agySessionId: AGY, lastSyncedUuid: AFTER_STEER }));
}

function ownSessionOf(hasMap: boolean): typeof AGY | typeof SESSION {
  if (hasMap) {
    return AGY;
  }
  return SESSION;
}

/** What a second bridge sent `agy` after the crash, with the conversation opened again the given way. */
async function promptsAfterCrash(
  root: string,
  how: {
    readonly isResumeTaken: boolean;
    readonly hasMap: boolean;
    readonly hasFlushedCursor?: boolean;
    readonly prompt?: "skip" | "refuse";
    readonly promptResult?: JsonRecord;
  },
): Promise<{
  readonly prompts: string;
  readonly hasSavedMap: boolean;
  readonly hasNewSession: boolean;
  readonly frames: string;
}> {
  const hasSavedMap = await Bun.file(mapPathOf(root)).exists();
  if (!how.hasMap) {
    await Bun.$`rm -f ${mapPathOf(root)}`.quiet();
  } else if (how.hasFlushedCursor === true) {
    await cursorPastTheSteer(root);
  }
  if (how.isResumeTaken) {
    // `agy` answers for a conversation of its own: the one the map names, or the bridge's own id when none does.
    await Bun.write(`${root}/own-session`, ownSessionOf(how.hasMap));
  } else {
    await Bun.$`rm -f ${root}/own-session`.quiet();
  }
  await Bun.$`rm -f ${root}/newed ${root}/prompts ${root}/prompt-reply`.quiet();
  if (how.prompt === "refuse") {
    await Bun.write(`${root}/prompt-reply`, '"error":{"code":-32602,"message":"recovery prompt refused"}');
  } else if (how.promptResult !== undefined) {
    await Bun.write(`${root}/prompt-reply`, `"result":${JSON.stringify(how.promptResult)}`);
  }
  await Bun.write(`${root}/resumed`, "");
  const second = translator(root, [`--resume=${SESSION}`, "--agy-reads=off"]);
  const out = said(second);
  try {
    second.stdin.write(`${JSON.stringify(controlLine("init-2", { subtype: "initialize" }))}\n`);
    if (how.prompt === "skip") {
      await waitUntil(() => out.text().includes('"subtype":"init"'), "the reopened session's init", {
        ending: out.ending,
      });
    } else {
      second.stdin.write(
        `${JSON.stringify({ type: "user", message: { role: "user", content: "what now?" } })}\n`,
      );
      await waitUntil(() => out.text().includes('"state":"idle"'), "the reopened session's completed turn", {
        ending: out.ending,
      });
    }
    second.stdin.end();
    await second.exited;
    const file = Bun.file(`${root}/prompts`);
    let prompts = "";
    if (await file.exists()) {
      prompts = await file.text();
    }
    return {
      prompts,
      hasSavedMap,
      hasNewSession: await Bun.file(`${root}/newed`).exists(),
      frames: out.text(),
    };
  } finally {
    await ended(second);
  }
}

function occurrences(text: string, word: string): number {
  return text.split(word).length - 1;
}

/** The uuid the bridge gave the peer message, read from the enqueue record it wrote before giving it to `agy`. */
async function peerUuidOf(transcript: string): Promise<string> {
  for (const line of (await Bun.file(transcript).text()).split("\n")) {
    const record = parseJsonRecordLine(line);
    const content = stringField(record, "content") ?? "";
    if (stringField(record, "operation") === "enqueue" && content.includes(PEER_TEXT)) {
      return stringField(record, "commandUuid") ?? "";
    }
  }
  throw new Error("the peer message's enqueue record is not in the transcript");
}

export type { CrashedSession };
export { CRASH_TEST_MS, crashedSession, INSTRUCTION, occurrences, PEER_TEXT, promptsAfterCrash };
