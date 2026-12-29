import { createAsyncQueue } from "./_acp-fake-queue.ts";
import type { AgentAnswer, AgyConnection, AgyRoster, JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import type { ConnectionLaunches } from "./acp-session-deps.types.ts";
import type {
  AgyContext,
  AgyNews,
  AgyOpened,
  AgyOpening,
  AgyPrompt,
  AgyWork,
  AttachedFile,
  SubagentPlace,
} from "./agy-connection.types.ts";

/* A session's `agy` that is only what the session asks of it and what it is told, for tests of the session. */

type AgyChange = Parameters<AgyConnection["configure"]>[0];

/** What the translator told `agy` of a call it waited on: that it may run, why it may not, or the person's answers. */
type AgentReply =
  | { readonly id: string; readonly decision: "allow" }
  | { readonly id: string; readonly decision: "refuse" | "reply"; readonly text: string };

/**
 * What the translator asked of `agy`, by name: `open` a new conversation, `reopen` one, give a `prompt`, `configure` a
 * model or effort, `stop` the turn, `stopSubagent`, `endSubagentProcess`, `act` on what the person did.
 */
interface AgyCallRecord {
  readonly method: string;
  readonly params: JsonRecord;
}

interface FakeAgy {
  readonly connection: AgyConnection;
  readonly calls: AgyCallRecord[];
  /** Every answer the translator gave to what `agy` asked, in the order given. */
  readonly replies: AgentReply[];
  /** The session's instructions, each time they were given. */
  readonly briefs: (string | undefined)[];
  /** Whether `agy` gets as far as a model call, which is when it takes in what it is told beside a message. */
  readonly modelCalls: { isReached: boolean };
  /**
   * Where a subagent runs, nothing for an `agy` that runs none: in a process its model does not reach, unless the test
   * says otherwise, which only the person can have ended.
   */
  readonly subagents: { place: SubagentPlace | undefined };
  emit(news: AgyNews): void;
  /** Whether the translator has taken in all that `agy` said. */
  isHeard(): boolean;
  closeIncoming(): void;
}

const ROSTER_SESSION_ID = "agy-sess-1";
/** What an opened `agy` answers: the conversation, and the model it runs. */
const ROSTER_RESULT: JsonRecord = { sessionId: ROSTER_SESSION_ID, model: "gemini-4-neon" };
const EFFORTS = ["low", "medium", "high"] as const;
const ROSTER: AgyRoster = {
  contextWindow: 1_048_576,
  models: [
    { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: EFFORTS, defaultEffort: "medium" },
    { id: "gemini-4-argon", label: "Gemini 4 Argon", efforts: EFFORTS, defaultEffort: "medium" },
  ],
};

/** Where the pictures a person attached are kept. */
const ATTACHED = "/attached";

type Responder = (method: string, params: JsonRecord, agy: FakeAgy) => Promise<AgentAnswer> | AgentAnswer;

function openedOf(
  result: JsonRecord,
  resumed: string | undefined,
): Extract<AgyOpened, { readonly kind: "opened" }> {
  return {
    kind: "opened",
    conversation: resumed ?? stringField(result, "sessionId") ?? ROSTER_SESSION_ID,
    isResumed: resumed !== undefined,
    model: stringField(result, "model"),
  };
}

/** As the real connection opens: a conversation `agy` does not have is one it starts anew. */
async function openWith(
  ask: (method: string, params: JsonRecord) => Promise<AgentAnswer>,
  opening: AgyOpening,
): Promise<AgyOpened> {
  const { conversation, model, effort } = opening;
  const settings = wireObject([
    ["model", model],
    ["effort", effort],
  ]);
  let answer: AgentAnswer;
  if (conversation === undefined) {
    answer = await ask("open", settings);
  } else {
    answer = await ask("reopen", { sessionId: conversation, ...settings });
    if (answer.kind === "refused" && answer.message.includes("not found")) {
      return await openWith(ask, { ...opening, conversation: undefined });
    }
  }
  if (answer.kind === "result") {
    return openedOf(answer.result, conversation);
  }
  if (answer.kind === "refused") {
    return { kind: "failed", reason: answer.message };
  }
  return { kind: "failed", reason: undefined };
}

/** The connection to `fake`, whose calls are answered by `ask`. */
function connectionOf(
  fake: Omit<FakeAgy, "connection">,
  edges: Pick<AgyConnection, "incoming" | "close" | "launches"> & {
    ask(method: string, params: JsonRecord): Promise<AgentAnswer> | AgentAnswer;
  },
): AgyConnection {
  const { ask, ...rest } = edges;
  const asked = async (method: string, params: JsonRecord): Promise<AgentAnswer> => await ask(method, params);
  let files = 0;
  const untold = new Map<string, AgyContext>();
  return {
    ...rest,
    open: (opening: AgyOpening): Promise<AgyOpened> => openWith(asked, opening),
    attached: ATTACHED,
    saveAttached: ({ mediaType }: AttachedFile): string => {
      files += 1;
      return `${ATTACHED}/${files}.${mediaType.split("/")[1]}`;
    },
    prompt: ({ blocks, context, isPlan }: AgyPrompt): Promise<AgentAnswer> => {
      for (const told of context) {
        untold.set(told.text, told);
      }
      if (fake.modelCalls.isReached) {
        for (const told of untold.values()) {
          told.onTold?.();
        }
        untold.clear();
      }
      return asked("prompt", { prompt: [...blocks], context: context.map(({ text }) => text), isPlan });
    },
    stop: (): void => {
      fake.calls.push({ method: "stop", params: {} });
    },
    stopSubagent: (conversation: string): boolean => {
      fake.calls.push({ method: "stopSubagent", params: { sessionId: conversation } });
      return true;
    },
    placeOfSubagent: (): SubagentPlace | undefined => fake.subagents.place,
    endSubagentProcess: (conversation: string, ended: (task: string) => void): void => {
      fake.calls.push({ method: "endSubagentProcess", params: { sessionId: conversation } });
      for (const name of fake.subagents.place?.beside ?? []) {
        ended(name);
      }
    },
    act: (text: string): void => {
      fake.calls.push({ method: "act", params: { text } });
    },
    atIdle: (apply: () => void): void => apply(),
    workAtRisk: (): AgyWork => ({ owner: undefined, turn: undefined, tasks: [], calls: [], steers: [] }),
    endForChange: (): void => undefined,
    configure: (settings: AgyChange): void => {
      asked("configure", { ...settings }).catch((error: unknown): void => {
        queueMicrotask((): never => {
          throw error;
        });
      });
    },
    instruct: (brief: string | undefined): void => {
      fake.briefs.push(brief);
    },
    allow: (id: string): void => {
      fake.replies.push({ id, decision: "allow" });
    },
    refuse: (id: string, text: string): void => {
      fake.replies.push({ id, decision: "refuse", text });
    },
    reply: (id: string, text: string): void => {
      fake.replies.push({ id, decision: "reply", text });
    },
    lastWords: (): string => "",
  };
}

/** An `agy` that answers what it is asked as `responder` says. */
function createFakeAgy(responder: Responder, launches?: ConnectionLaunches): FakeAgy {
  const channel = createAsyncQueue<AgyNews>();
  const told = {
    calls: [],
    replies: [],
    briefs: [],
    modelCalls: { isReached: true },
    subagents: { place: { beside: ["conv/task-9"], isInTurn: false } },
    emit: channel.push,
    isHeard: channel.isRead,
    closeIncoming: channel.end,
  } satisfies Omit<FakeAgy, "connection">;
  const fake: FakeAgy = {
    ...told,
    connection: connectionOf(told, {
      ask: (method: string, params: JsonRecord): Promise<AgentAnswer> | AgentAnswer => {
        fake.calls.push({ method, params });
        return responder(method, params, fake);
      },
      incoming: (): AsyncIterable<AgyNews> => channel.iterable,
      launches,
      close: channel.end,
    }),
  };
  return fake;
}

/** An `agy` asked something beside the session's own: it answers each message with `words`. */
function asideAgy(words: string): FakeAgy {
  return createFakeAgy((method: string, _params: JsonRecord, fake: FakeAgy): AgentAnswer => {
    if (method === "open") {
      return { kind: "result", result: { sessionId: "agy-aside", model: "gemini-4-neon" } };
    }
    fake.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } }));
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
}

/** `agy` says something of its turn. */
function updateOf(update: JsonRecord): AgyNews {
  return { kind: "update", update };
}

/** `agy` streams a piece of its reply. */
function said(text: string): AgyNews {
  return updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

/** `agy` streams a piece of a thought. */
function thought(text: string): AgyNews {
  return updateOf({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
}

/** `agy` begins a `run_command` call under `toolCallId`. */
function commandCallOf(toolCallId: string): AgyNews {
  return updateOf({ sessionUpdate: "tool_call", toolCallId, title: "run_command", kind: "execute" });
}

/** `agy` asks for leave to run the call. */
function askOf(call: JsonRecord): AgyNews {
  return { kind: "ask", id: stringField(call, "toolCallId") ?? "", call, subagent: undefined };
}

/** `agy` asks the person the questions of a call, given as its `ask_question` takes them. */
function questionOf(id: string, questions: readonly JsonRecord[]): AgyNews {
  const call = {
    toolCallId: id,
    name: "ask_question",
    title: "ask_question",
    kind: "other",
    rawInput: { questions: [...questions] },
  };
  return { kind: "question", id, call };
}

export type { AgentReply, FakeAgy };
export {
  asideAgy,
  askOf,
  commandCallOf,
  createFakeAgy,
  questionOf,
  ROSTER,
  ROSTER_RESULT,
  ROSTER_SESSION_ID,
  said,
  thought,
  updateOf,
};
