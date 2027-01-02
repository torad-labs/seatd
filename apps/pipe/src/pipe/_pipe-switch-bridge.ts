import { parseJsonRecordLine, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { initOf, inputOf } from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";

/*
 * A stand-in for the `agy` bridge, as the launcher starts it: it writes what the bridge writes. Its program takes one
 * of its models and refuses the other, as an account without it does, and says which model it opens on only once the
 * test lets it.
 */

const ARGON = "claude-antigravity--gem-4-argon";
const NOT_OFFERED = "Model gemini-4-argon is not available to this account";
/** The conversation plain Claude forked from the one Desktop resumed, as it says at its start. */
const FORKED_ID = "cfb182dd-0000-4000-8000-0000000000f1";
/** How often the stand-in reads what the launcher wrote to it; the launcher writes whole lines. */
const READ_EVERY_MS = 1;
const MODEL_FLAG = "--model";

/** The model a started program was given, whichever way its flag is spelled. */
function modelOf(process: FakeProcess | undefined): string | undefined {
  const argv = process?.argv ?? [];
  const joined = argv.find((arg) => arg.startsWith(`${MODEL_FLAG}=`));
  if (joined !== undefined) {
    return joined.slice(MODEL_FLAG.length + 1);
  }
  const at = argv.indexOf(MODEL_FLAG);
  if (at === -1) {
    return undefined;
  }
  return argv[at + 1];
}

/** A bridge the launcher started as `process`: it reads what the launcher wrote and says what a bridge writes. */
interface RunningTranslator {
  readonly process: FakeProcess;
  /** What its program was given to run, each message as it was sent. */
  readonly prompts: readonly string[];
  stop(): Promise<void>;
}

interface Gates {
  readonly gate: Promise<void>;
  readonly opens: Promise<void>;
}

async function readInput(feed: () => void, isOver: () => boolean): Promise<void> {
  if (isOver()) {
    return;
  }
  feed();
  await Bun.sleep(READ_EVERY_MS);
  await readInput(feed, isOver);
}

function bridgeResult(uuid: string | undefined, isStopped: boolean): JsonRecord {
  let stopReason = "end_turn";
  if (isStopped) {
    stopReason = "cancelled";
  }
  return wireObject([
    ["type", "result"],
    ["subtype", "success"],
    ["is_error", isStopped],
    ["stop_reason", stopReason],
    ["session_id", FORKED_ID],
    ["user_message_uuid", uuid ?? null],
    ["result", "Done."],
  ]);
}

function controlReply(id: string | undefined, error?: string): JsonRecord {
  if (error === undefined) {
    return wireObject([
      ["type", "control_response"],
      [
        "response",
        wireObject([
          ["subtype", "success"],
          ["request_id", id ?? null],
        ]),
      ],
    ]);
  }
  return wireObject([
    ["type", "control_response"],
    [
      "response",
      wireObject([
        ["subtype", "error"],
        ["request_id", id ?? null],
        ["error", error],
      ]),
    ],
  ]);
}

/**
 * The bridge as the launcher sees it: a message and a switch wait for its program to open, a Stop before that ends
 * every message sent ahead of it, and argon is a model its program does not open on. All else is answered at once.
 */
function createBridge(
  process: FakeProcess,
  say: (frame: JsonRecord) => void,
): { take(line: JsonRecord): void; open(): void; readonly prompts: readonly string[] } {
  const prompts: string[] = [];
  const isRefused = modelOf(process) === ARGON;
  let waiting: JsonRecord[] = [];
  let isOpen = false;
  const serve = (line: JsonRecord): void => {
    const uuid = stringField(line, "uuid");
    if (line.type === "control_request") {
      const id = stringField(line, "request_id");
      if (isRefused) {
        say(controlReply(id, `agy could not start: ${NOT_OFFERED}`));
      } else {
        say(controlReply(id));
      }
      return;
    }
    prompts.push(JSON.stringify(recordField(line, "message")));
    say({ ...line, isReplay: true });
    say(bridgeResult(uuid, false));
  };
  const stop = (id: string | undefined): void => {
    const stopped = waiting.filter((line) => line.type === "user");
    waiting = waiting.filter((line) => line.type !== "user");
    for (const line of stopped) {
      say(bridgeResult(stringField(line, "uuid"), true));
    }
    say(controlReply(id));
  };
  return {
    prompts,
    open: (): void => {
      isOpen = true;
      say(parseJsonRecordLine(initOf(FORKED_ID, modelOf(process) ?? "")) ?? {});
      for (const line of waiting.splice(0)) {
        serve(line);
      }
    },
    take: (line: JsonRecord): void => {
      if (line.type !== "user" && line.type !== "control_request") {
        // An answer of Desktop's to something the program asked: nothing to say back.
        return;
      }
      const subtype = stringField(recordField(line, "request"), "subtype");
      if (subtype === "interrupt") {
        stop(stringField(line, "request_id"));
      } else if (subtype !== undefined && subtype !== "set_model") {
        say(controlReply(stringField(line, "request_id")));
      } else if (isOpen) {
        serve(line);
      } else {
        waiting.push(line);
      }
    },
  };
}

function runTranslatorAs(process: FakeProcess, gates: Gates): RunningTranslator {
  let isOver = false;
  const bridge = createBridge(process, (frame) => {
    if (!isOver) {
      process.say(JSON.stringify(frame));
    }
  });
  let read = 0;
  const feed = (): void => {
    const lines = inputOf(process).split("\n").slice(0, -1);
    for (const line of lines.slice(read)) {
      const record = parseJsonRecordLine(line);
      if (record !== undefined) {
        bridge.take(record);
      }
    }
    read = lines.length;
  };
  const reading = readInput(feed, () => isOver);
  void Promise.all([gates.gate, gates.opens]).then(
    () => {
      if (!isOver) {
        bridge.open();
      }
    },
    (error: unknown) => reportError(error),
  );
  return {
    process,
    prompts: bridge.prompts,
    stop: (): Promise<void> => {
      isOver = true;
      return reading;
    },
  };
}

export type { RunningTranslator };
export { ARGON, FORKED_ID, modelOf, NOT_OFFERED, runTranslatorAs };
