import { recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { session } from "../../translators/_desktop-samples.ts";
import { type Call, encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { panel as idle, type OwnershipScene, paste, scene } from "./_ownership-scene.adapter.ts";
import { panel } from "./_terminal-input.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const { join, mkdirSync, writeFileSync }: typeof fixture = fixture;
const KEY_INTERVAL = 400;
const THIRD = 3;
const FOURTH = 4;
const interrupt = { type: "control_request", name: "interrupt", id: "stop", payload: {} } as const;
const stop = { hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" };

// The only sources of new facts here are AGY's on-disk log, its hooks and
// its screen. No direct keyboard, receipt, completion or settlement calls.
interface Exchange extends OwnershipScene {
  append(...rows: JsonRecord[]): void;
  hook(payload: JsonRecord): JsonRecord[];
}
async function exchange(run: (s: Exchange) => void | Promise<void>): Promise<void> {
  const s = scene();
  try {
    const dir = join(s.dir, "brain", session, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "transcript_full.jsonl");
    let contents = "";
    writeFileSync(path, contents);
    let now = 0;
    Object.assign(s.wall.queries, { identity: { conversation: session, model: undefined } });
    Object.assign(s.wall, { listener: { close: (): void => undefined } });
    Object.assign(s.wall.keyboard, {
      clock: () => {
        now += KEY_INTERVAL;
        return now;
      },
    });
    await run({
      ...s,
      append(...rows: JsonRecord[]): void {
        for (const row of rows) {
          contents += `${JSON.stringify(row)}\n`;
        }
        writeFileSync(path, contents);
      },
      hook(payload: JsonRecord): JsonRecord[] {
        const answers: JsonRecord[] = [];
        receiveHook(s.wall, {
          payload: { conversationId: session, ...payload },
          gone: new Promise<void>(() => undefined),
          answer: (value: JsonRecord): void => {
            answers.push(value);
          },
        });
        return answers;
      },
    });
  } finally {
    await s.close();
  }
}

function input(step: number, text: string): JsonRecord {
  return {
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    status: "DONE",
    [wireNames.stepIndex]: step,
    content: ["<USER_REQUEST>", text, "</USER_REQUEST>"].join("\n"),
  };
}
function planner(step: number, content: string, calls: JsonRecord[] = []): JsonRecord {
  return {
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "DONE",
    [wireNames.stepIndex]: step,
    [wireNames.toolCalls]: calls,
    content,
  };
}
function submit(s: Exchange, id: string, text: string): void {
  s.show(idle);
  const dispatch = s.bound.read(encodeDesktop(user(id, text)));
  if (dispatch !== "transferring" || s.writes.at(-1) !== `${paste(text)}\r`) {
    throw new Error(`Expected an immediate submission for ${id}`);
  }
}
function queue(s: Exchange, id: string, text: string, rows: string[] = []): void {
  s.show(panel(rows));
  const dispatch = s.bound.read(encodeDesktop(user(id, text, "next")));
  if (dispatch !== "transferring" || s.writes.at(-1) !== paste(text)) {
    throw new Error(`Missing paste for ${id}`);
  }
  s.show(panel(rows, text));
  if (s.writes.at(-1) !== "\r") {
    throw new Error(`Missing submit for ${id}`);
  }
  s.show(panel([...rows, text]));
  if (!lifecycle(s, "queued").includes(id)) {
    throw new Error(`Missing queued lifecycle for ${id}`);
  }
}
function lifecycle(s: Exchange, state: string): unknown[] {
  return s.frames
    .filter((f) => f.type === "command_lifecycle" && f.state === state)
    .map((f) => f[wireNames.commandUuid]);
}
function responses(s: Exchange, id: string): JsonRecord[] {
  return s.frames.flatMap((frame) => {
    const value = recordField(frame, "response");
    if (frame.type === "control_response" && value?.[wireNames.requestId] === id) {
      return [value];
    }
    return [];
  });
}
function promote(target: string): Call {
  return {
    type: "control_request",
    name: "update_queued_message",
    id: "click",
    payload: { [wireNames.messageUuid]: target, priority: "now" },
  } as const;
}
function cancel(target: string): Call {
  return {
    type: "control_request",
    name: "cancel_async_message",
    id: "cancel",
    payload: { [wireNames.messageUuid]: target },
  } as const;
}
function flush(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

export {
  cancel,
  type Exchange,
  exchange,
  FOURTH,
  flush,
  input,
  interrupt,
  lifecycle,
  planner,
  promote,
  queue,
  responses,
  stop,
  submit,
  THIRD,
};
