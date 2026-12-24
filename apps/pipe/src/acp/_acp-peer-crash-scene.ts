import { EMPTIED, layStore } from "../adapters/agy-state/_agy-pinned-store-scene.ts";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine } from "./_acp-fake.ts";
import {
  agyLogIn,
  agysIn,
  type FakeAgy,
  hasAgyDone,
  layFakeAgy,
  messagesGivenIn,
  removeAgyFolder,
} from "./_acp-fake-agy-control.adapter.ts";
import type { FakeAgyPlan } from "./_acp-fake-agy-wire.adapter.ts";
import { ended, said, translator } from "./_acp-peer-crash-bridge.ts";
import {
  inboxKeyPath,
  peerFolder,
  peerMessage,
  receivePeerReceipt,
  sendPeerLines,
  validPeerAuth,
} from "./_acp-peer-scene.ts";
import { type Ending, waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, parseJsonRecordLine, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The scene the crash-and-reopen cases share: a real `seatd-pipe --agy` that took a peer's message while `agy` runs a
 * foreground tool and answered `delivered`, killed before the message's own user line was written, and a second bridge
 * opening the conversation again whichever way a case asks for.
 */

const SESSION = "crash-1";
const TOOL_ID = "foreground-build";
const PEER_TEXT = "the cache is stale";
const INSTRUCTION = "run the build";
/** Each case runs two real bridges, each with its `agy`, which the default per-test deadline does not cover. */
const CRASH_TEST_MS = 30_000;
const AFTER_STEER = "a-after-steer";

/** `agy` reads a file, which needs nobody's leave; the step it is. */
async function callOf(agy: FakeAgy | undefined, callId: string): Promise<number> {
  const args = wireObject([["AbsolutePath", "notes.md"]]);
  const called = await agy?.cue({ cue: "call", callId, name: "view_file", args });
  return Number(called?.step);
}

/** Runs the first bridge until the peer's message, sent while a tool runs, is answered, then kills it; the answer. */
async function answeredThenKilled(root: string, isRead: boolean, peerText: string): Promise<JsonRecord> {
  await layFakeAgy(root, {});
  const first = translator(root, [`--session-id=${SESSION}`]);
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
    await waitUntil(async () => (await messagesGivenIn(root)).length === 1, "agy reading the instruction", {
      ending: out.ending,
    });
    const [agy] = await agysIn(root);
    const step = await callOf(agy, TOOL_ID);
    await waitUntil(() => out.text().includes(TOOL_ID), "the foreground tool", { ending: out.ending });
    await sendPeerLines(socket, [await validPeerAuth(key), peerMessage(root, "peer-1", peerText), ""]);
    const receipt = await sender.receipt;
    if (isRead) {
      await agy?.cue({ cue: "result", step, status: "DONE", text: "notes" });
      await readRecorded(root, out.ending);
      const before = await cursorOf(root);
      await agy?.cue({ cue: "say", text: "The build goes on." });
      await callOf(agy, "next-tool");
      await waitUntil(async () => (await cursorOf(root)) !== before, "the reply being on record", {
        ending: out.ending,
      });
    }
    // A crash: the turn never ends.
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

/** The bridge saw in `agy`'s transcript that it read the peer's message, given with the model call after the tool. */
async function readRecorded(root: string, ending: Ending): Promise<void> {
  const transcript = await transcriptOf(root);
  const uuid = await peerUuidOf(transcript);
  await waitUntil(
    async () => {
      const jsonl = await Bun.file(transcript).text();
      return jsonl.split("\n").some((line) => {
        const record = parseJsonRecordLine(line);
        return record?.commandUuid === uuid && record.reason === "absorbed_mid_turn";
      });
    },
    "the bridge recording that agy read the peer's message",
    { ending },
  );
}

async function crashedSession(options?: {
  readonly isRead?: boolean;
  readonly peerText?: string;
}): Promise<CrashedSession> {
  const root = await peerFolder();
  await Bun.$`mkdir -p ${root}/project`.quiet();
  try {
    return {
      root,
      receipt: await answeredThenKilled(root, options?.isRead === true, options?.peerText ?? PEER_TEXT),
    };
  } catch (error) {
    await removeAgyFolder(root);
    throw error;
  }
}

/** The conversation the first bridge's `agy` opened. */
async function firstConversationOf(root: string): Promise<string> {
  const opened = (await agyLogIn(root)).find((entry) => entry.event === "opened");
  return stringField(opened, "conversation") ?? "";
}

function mapPathOf(root: string): string {
  return `${root}/.claude/sessions/acp-map-${SESSION}.json`;
}

/** Where the session map says `agy` stands in the transcript. */
async function cursorOf(root: string): Promise<string | undefined> {
  return stringField(await Bun.file(mapPathOf(root)).json(), "lastSyncedUuid");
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
  await Bun.write(
    mapPathOf(root),
    JSON.stringify({
      agySessionId: await firstConversationOf(root),
      lastSyncedUuid: AFTER_STEER,
      hasPinnedServers: false,
    }),
  );
}

/**
 * Which conversation `agy` knows when the second bridge asks for one: that of the map, the bridge's own id when no map
 * names another, or none.
 */
async function keepConversation(root: string, how: Reopening): Promise<void> {
  const brain = fixtureBrainOf(root);
  const known = await firstConversationOf(root);
  if (!how.isResumeTaken) {
    await Bun.$`rm -rf ${brain}`.quiet();
  } else if (!how.hasMap) {
    await Bun.$`mv ${brain}/${known} ${brain}/${SESSION}`.quiet();
    // With no map, only the store of the conversation says that it holds no servers of a launcher that is gone.
    await layStore(root, SESSION, [EMPTIED]);
  }
}

/**
 * How the turn of the second bridge ends: answered, failed with its message unread, or killed before `agy` reads it.
 */
type TurnEnd = "answered" | "failed" | "killed";

const PLANS: Readonly<Record<TurnEnd, FakeAgyPlan>> = {
  answered: { reply: "Nothing now." },
  failed: { failure: "recovery prompt refused" },
  killed: { isStuck: true },
};

interface Reopening {
  readonly isResumeTaken: boolean;
  readonly hasMap: boolean;
  readonly hasFlushedCursor?: boolean;
  /** Without one no message is given. */
  readonly end?: TurnEnd | "none";
}

/** What a second bridge gave `agy` after the crash, with the conversation opened again the given way. */
async function promptsAfterCrash(
  root: string,
  how: Reopening,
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
  await keepConversation(root, how);
  const { end = "answered" } = how;
  if (end !== "none") {
    await layFakeAgy(root, PLANS[end]);
  }
  const given = (await messagesGivenIn(root)).length;
  const logged = (await agyLogIn(root)).length;
  const second = translator(root, [`--resume=${SESSION}`]);
  const out = said(second);
  try {
    second.stdin.write(`${JSON.stringify(controlLine("init-2", { subtype: "initialize" }))}\n`);
    if (end === "none") {
      await waitUntil(() => out.text().includes('"subtype":"init"'), "the reopened session's init", {
        ending: out.ending,
      });
    } else {
      second.stdin.write(
        `${JSON.stringify({ type: "user", message: { role: "user", content: "what now?" } })}\n`,
      );
      if (end === "killed") {
        await waitUntil(() => hasAgyDone(root, "left unread"), "the message reaching agy", {
          ending: out.ending,
        });
        second.kill("SIGKILL");
      } else {
        await waitUntil(
          () => out.text().includes('"state":"idle"'),
          "the reopened session's completed turn",
          {
            ending: out.ending,
          },
        );
      }
    }
    second.stdin.end();
    await second.exited;
    const messages = (await messagesGivenIn(root)).slice(given);
    const opens = (await agyLogIn(root)).slice(logged).filter((entry) => entry.event === "started");
    return {
      prompts: messages.flatMap((message) => [...message.told, message.text]).join("\n"),
      hasSavedMap,
      hasNewSession: opens.some((open) => !arrayField(open, "args").includes("--conversation")),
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
