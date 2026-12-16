import {
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  ROSTER_RESULT,
  updateEnvelope,
} from "../acp/_acp-fake.ts";
import type { AcpAnswer, JsonRecord } from "../acp/acp.types.ts";
import { parseJsonRecordLine, recordField, stringField } from "../acp/acp-json.policy.ts";
import { runAcpSession } from "../acp/acp-session.service.ts";
import { FABLE, GEMINI, initOf, inputOf, launchArgsOn, onSession, typed } from "./_pipe-clear-scene.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { SCOPE, until } from "./_pipe-scene.ts";

/*
 * A Desktop session on plain Claude whose model the person switches to an `agy` model (32-pipe-seats.md section 2.1),
 * driven through the whole launcher with the production ACP translator as the replacement and only `agy` scripted.
 * `agy` takes one of its models and refuses the other, as an account without it does. Plain Claude is the test's
 * hand: it says what the test has it say.
 */

const ARGON = "claude-antigravity--gem-4-argon";
const ARGON_UPSTREAM = "gemini-4-argon";
const NOT_OFFERED = `Model ${ARGON_UPSTREAM} is not available to this account`;
const REFUSED_CODE = -32_602;
/** The conversation plain Claude forked from the one Desktop resumed, as it says at its start. */
const FORKED_ID = "cfb182dd-0000-4000-8000-0000000000f1";
const TO_ARGON = `{"type":"control_request","request_id":"to-argon","request":{"subtype":"set_model","model":"${ARGON}"}}`;
const TO_GEMINI = `{"type":"control_request","request_id":"to-gemini","request":{"subtype":"set_model","model":"${GEMINI}"}}`;
const NEXT_WORDS = "What next?";
const NEXT = typed(NEXT_WORDS, "", "next-1");
/** How often the translator reads what the launcher wrote to it; the launcher writes whole lines. */
const READ_EVERY_MS = 1;
const MODEL_FLAG = "--model";

/** The production ACP translator, started as `process`: it reads what the launcher wrote and says what it writes. */
interface RunningTranslator {
  readonly process: FakeProcess;
  /** What `agy` was asked to run, each prompt as it was sent. */
  readonly prompts: readonly string[];
  stop(): Promise<void>;
}

/** An `agy` that opens on any model but argon, and answers a prompt with one line of text. */
function scriptedAgy(prompts: string[]): ReturnType<typeof createFakeAgy> {
  return createFakeAgy((method, params, self): AcpAnswer => {
    if (
      method === "session/set_config_option" &&
      params.configId === "model" &&
      params.value === ARGON_UPSTREAM
    ) {
      return { kind: "refused", code: REFUSED_CODE, message: NOT_OFFERED };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      prompts.push(JSON.stringify(params.prompt));
      self.emit(
        updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } }),
      );
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

/** The translator's own arguments: what follows its mode flag, as the translator's entry hands them on. */
function translatorArgsOf(argv: readonly string[]): readonly string[] {
  return argv.slice(argv.indexOf("--acp") + 1);
}

async function readInput(
  process: FakeProcess,
  into: (written: string) => void,
  isOver: () => boolean,
): Promise<void> {
  if (isOver()) {
    return;
  }
  into(inputOf(process));
  await Bun.sleep(READ_EVERY_MS);
  await readInput(process, into, isOver);
}

function runTranslatorAs(process: FakeProcess): RunningTranslator {
  const prompts: string[] = [];
  const stdin = createLineStream();
  const shutdown = Promise.withResolvers<void>();
  const harness = createSessionHarness({ argv: translatorArgsOf(process.argv), agy: scriptedAgy(prompts) });
  let isOver = false;
  const session = runAcpSession(
    {
      ...harness.deps,
      writeLine: (frame: JsonRecord): void => {
        if (!isOver) {
          process.say(JSON.stringify(frame));
        }
      },
    },
    stdin.iterable,
    { shutdown: shutdown.promise },
  );
  let fed = 0;
  const feed = (written: string): void => {
    const lines = written.split("\n").slice(0, -1);
    for (const line of lines.slice(fed)) {
      const record = parseJsonRecordLine(line);
      if (record !== undefined) {
        stdin.push(record);
      }
    }
    fed = lines.length;
  };
  const reading = readInput(process, feed, () => isOver);
  let stopped: Promise<void> | undefined;
  return {
    process,
    prompts,
    stop: (): Promise<void> => {
      if (stopped === undefined) {
        isOver = true;
        shutdown.resolve();
        stdin.end();
        stopped = Promise.all([session, reading]).then(() => undefined);
      }
      return stopped;
    },
  };
}

/** A running session, its programs in the order started, and the translators among them. */
interface AnswerScene {
  readonly host: Host;
  readonly running: Promise<number>;
  readonly native: FakeProcess | undefined;
  readonly translators: readonly RunningTranslator[];
  seen(): readonly string[];
}

/** How a program the launcher starts fares: it runs as asked, or ends at once, as one that cannot run does. */
type Fate = "runs" | "endsAtOnce";

/** A program ends on the first signal the launcher sends it; a translator stops reading and writing first. */
function endOnSignal(host: Host, translators: readonly RunningTranslator[]): void {
  const ended = new Set<FakeProcess>();
  host.onSignal((process, signal) => {
    if (ended.has(process)) {
      return;
    }
    ended.add(process);
    const translator = translators.find((each) => each.process === process);
    const stopping = translator?.stop() ?? Promise.resolve();
    void stopping.then(
      () => process.end({ code: undefined, signal }),
      (error: unknown) => reportError(error),
    );
  });
}

/**
 * Runs `body` on a session Desktop launched on plain Claude, its first program up and on its own conversation. Every
 * program started for an `agy` model is the production translator; `fates` says, by start order, which end at once.
 */
async function onClaudeSession(
  body: (scene: AnswerScene) => Promise<void>,
  options?: { readonly firstLines?: readonly string[]; readonly fates?: readonly Fate[] },
): Promise<void> {
  const translators: RunningTranslator[] = [];
  await onSession(
    launchArgsOn(FABLE),
    async ({ host, running, first, seen }) => {
      endOnSignal(host, translators);
      first?.say(initOf(FORKED_ID, FABLE));
      await until(() => seen().length > 0, "plain Claude said which conversation it is on");
      try {
        await body({ host, running, native: first, translators, seen });
      } finally {
        await Promise.all(translators.map((each) => each.stop()));
      }
    },
    {
      ...(options?.firstLines !== undefined && { firstLines: options.firstLines }),
      onStart: (process: FakeProcess, index: number): void => {
        if (options?.fates?.[index] === "endsAtOnce") {
          process.end({ code: 1, signal: undefined });
          return;
        }
        process.moveTo(SCOPE);
        if (process.argv.includes("--acp")) {
          translators.push(runTranslatorAs(process));
        }
      },
    },
  );
}

/** What Desktop was told in answer to `requestId`: each answer's subtype and error, in order. */
function answersTo(seen: readonly string[], requestId: string): readonly string[] {
  return seen
    .map((line) => recordField(parseJsonRecordLine(line), "response"))
    .filter((response) => stringField(response, "request_id") === requestId)
    .map((response) => [stringField(response, "subtype"), stringField(response, "error")].join(" ").trim());
}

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

export type { AnswerScene, Fate, RunningTranslator };
export {
  ARGON,
  ARGON_UPSTREAM,
  answersTo,
  FORKED_ID,
  modelOf,
  NEXT,
  NEXT_WORDS,
  onClaudeSession,
  TO_ARGON,
  TO_GEMINI,
};
