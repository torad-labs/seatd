import { parseJsonRecordLine, recordField, stringField } from "../acp/acp-json.policy.ts";
import { FABLE, GEMINI, initOf, launchArgsOn, onSession, typed } from "./_pipe-clear-scene.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { SCOPE, until } from "./_pipe-scene.ts";
import type { StandIn } from "./_pipe-stand-in.ts";
import { ARGON, FORKED_ID, type RunningTranslator, runTranslatorAs } from "./_pipe-switch-bridge.ts";

/*
 * A Desktop session, on plain Claude unless the test says otherwise, whose model the person switches, driven through
 * the whole launcher with a stand-in for the `agy` bridge (`_pipe-switch-bridge.ts`). Plain Claude is the test's hand:
 * it says what the test has it say.
 */

const TO_ARGON = `{"type":"control_request","request_id":"to-argon","request":{"subtype":"set_model","model":"${ARGON}"}}`;
const TO_GEMINI = `{"type":"control_request","request_id":"to-gemini","request":{"subtype":"set_model","model":"${GEMINI}"}}`;
const NEXT_WORDS = "What next?";
const NEXT = typed(NEXT_WORDS, "", "next-1");

/** A running session, its programs in the order started, the translators among them, and the daemon. */
interface AnswerScene {
  readonly host: Host;
  readonly daemon: StandIn;
  readonly running: Promise<number>;
  readonly native: FakeProcess | undefined;
  readonly translators: readonly RunningTranslator[];
  seen(): readonly string[];
  /** Delivers `signal` to the launcher, as the system does. */
  signal(name: string): void;
}

/** How a program the launcher starts fares: it runs as asked, or ends at once, as one that cannot run does. */
type Fate = "runs" | "endsAtOnce";

/** The session's launch and its programs: see `onClaudeSession`. */
interface SceneOptions {
  readonly firstLines?: readonly string[];
  readonly fates?: readonly Fate[];
  /** The model Desktop launched the session on; plain Claude Fable unless said. */
  readonly on?: string;
  /** Opens when `agy` may answer which model it opens on; open from the start unless given. */
  readonly gate?: Promise<void>;
  /** By the order translators start: when each one's `agy` may answer its open; at once unless given. */
  readonly opens?: readonly (Promise<void> | undefined)[];
  readonly hasSeatdLines?: boolean;
}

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
 * Runs `body` on a session Desktop launched on `on`, its first program up and on its own conversation. Every program
 * started for an `agy` model is the stand-in bridge; `fates` says, by start order, which end at once.
 */
async function onClaudeSession(
  body: (scene: AnswerScene) => Promise<void>,
  options?: SceneOptions,
): Promise<void> {
  const translators: RunningTranslator[] = [];
  const gate = options?.gate ?? Promise.resolve();
  const on = options?.on ?? FABLE;
  let deliver: (signal: string) => void = (): void => undefined;
  await onSession(
    [...launchArgsOn(on), "--resume-session-at=checkpoint", "--resume-drops-turn=discarded"],
    async ({ host, daemon, running, first, seen }) => {
      endOnSignal(host, translators);
      if (first?.argv.includes("--agy") !== true) {
        first?.say(initOf(FORKED_ID, on));
      }
      await until(() => seen().length > 0, "the first program said which conversation it is on");
      const signal = (name: string): void => deliver(name);
      try {
        await body({ host, daemon, running, native: first, translators, seen, signal });
      } finally {
        await Promise.all(translators.map((each) => each.stop()));
      }
    },
    {
      ...(options?.firstLines !== undefined && { firstLines: options.firstLines }),
      ...(options?.hasSeatdLines === true && { hasSeatdLines: true }),
      onSignal: (forward: (signal: string) => void): void => {
        deliver = forward;
      },
      onStart: (process: FakeProcess, index: number): void => {
        if (options?.fates?.[index] === "endsAtOnce") {
          process.end({ code: 1, signal: undefined });
          return;
        }
        process.moveTo(SCOPE);
        if (process.argv.includes("--agy")) {
          const opens = options?.opens?.[translators.length] ?? Promise.resolve();
          translators.push(runTranslatorAs(process, { gate, opens }));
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

/** Plain Claude's echo of the message `uuid`, on its own conversation. */
function echoOf(uuid: string): string {
  return `{"type":"user","uuid":"${uuid}","isReplay":true,"session_id":"${FORKED_ID}","message":{"role":"user","content":"${uuid}"}}`;
}

/** Plain Claude's result for the message `uuid`. */
function resultFor(uuid: string): string {
  return `{"type":"result","subtype":"success","is_error":false,"session_id":"${FORKED_ID}","user_message_uuid":"${uuid}","result":"done"}`;
}

/** Desktop's results, as Desktop reads them: every one, or only those for the message `uuid`. */
function resultsFor(seen: readonly string[], uuid?: string): readonly string[] {
  return seen.filter(
    (line) =>
      line.startsWith('{"type":"result"') &&
      (uuid === undefined || line.includes(`"user_message_uuid":"${uuid}"`)),
  );
}

export type { AnswerScene };
export { answersTo, echoOf, NEXT, NEXT_WORDS, onClaudeSession, resultFor, resultsFor, TO_ARGON, TO_GEMINI };
