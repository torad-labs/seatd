import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import { closeAndSettle } from "../acp/_acp-model-close.ts";
import type { LaunchFlags } from "../acp/_acp-model-config.ts";
import { messageText, type Trace } from "../acp/_acp-model-trace.ts";
import { type ModelWorld, settle } from "../acp/_acp-model-world.ts";
import { applyOp, startModelRun } from "../acp/_acp-session-model.ts";
import type { ModelOp } from "../acp/_acp-session-model-ops.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import type { SessionFact } from "../acp/acp-interaction-work.types.ts";
import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import { createDisplayReader } from "../acp/acp-record-display.policy.ts";
import { agyAdapter } from "../drivers/agy/agy-adapter.service.ts";
import { holdTogether } from "../drivers/pipe-adapter.contract.ts";
import type { DriverResult } from "../drivers/pipe-adapter.types.ts";
import { desktopTranslator } from "./desktop-translator.service.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";
import { openTranslator } from "./pipe-translator.service.ts";

/*
 * One run of the generated session model (`acp/_acp-session-model.ts`) as both routes to Desktop tell it. The bridge
 * draws it, and the record it kept of the same run then goes through the `agy` adapter and the `desktop` translator,
 * in the order it was made. What each told Desktop of its messages' answers and of the session's state is set side by
 * side, in order, once all is quiet and again once the session is over.
 *
 * Replay the display records in their original positions as well: seeing the user's line in Desktop is
 * separate from evidence of entry. Every successful answer must still have exactly one visible message.
 */

const OWNER = "desktop";

/** Each answer to a message and each state the session was said to be in, in the order Desktop was told them. */
type Answers = readonly string[];

interface Told {
  readonly bridge: Answers;
  readonly translator: Answers;
}

interface BothRoutes {
  readonly quiet: Told;
  readonly over: Told;
  /** The messages the translator said `agy` ran, and had not shown just once by then. */
  readonly misshown: readonly string[];
  /** Why what the adapter told of the whole session does not hold together, when it does not. */
  readonly contradiction: string | undefined;
}

interface Recorded {
  /** How many things had crossed the session's edges when the record told it. */
  readonly at: number;
  readonly fact: SessionFact;
}

/** The fields Desktop uses to distinguish a finished turn from a stopped or failed one. */
function endOf(result: JsonRecord): string {
  const { is_error: error, stop_reason: stop = null, terminal_reason: by = null } = result;
  return JSON.stringify({ error, stop, by });
}

function answersIn(frames: readonly JsonRecord[]): Answers {
  const told: string[] = [];
  // Desktop shows a session as idle until it is told otherwise.
  let state = "session idle";
  for (const frame of frames) {
    const next = `session ${String(frame.state)}`;
    if (frame.subtype === "session_state_changed" && next !== state) {
      state = next;
      told.push(state);
    } else if (frame.type === "result" && typeof frame.user_message_uuid === "string") {
      told.push(`${frame.user_message_uuid} ${endOf(frame)}`);
    }
  }
  return told;
}

function misshownIn(frames: readonly JsonRecord[]): string[] {
  const shown: unknown[] = [];
  const misshown: string[] = [];
  for (const frame of frames) {
    if (frame.type === "user") {
      shown.push(frame.uuid);
    } else if (
      frame.type === "result" &&
      frame.is_error === false &&
      typeof frame.user_message_uuid === "string"
    ) {
      misshown.push(frame.user_message_uuid);
    }
  }
  return misshown.filter((uuid) => shown.filter((other) => other === uuid).length !== 1);
}

/** The adapter and the translator of a session, told what its bridge recorded. */
class Replay {
  readonly adapter = agyAdapter(OWNER);
  readonly session: TranslatorSession;
  readonly facts: AdapterFact[] = [];
  readonly shown: JsonRecord[] = [];
  seq = 0;

  constructor(session: TranslatorSession) {
    this.session = session;
  }

  show({ frames }: TranslatorOutput): void {
    for (const frame of frames) {
      const line = parseJsonRecordLine(frame);
      if (line === undefined) {
        throw new Error(`the translator wrote a line that is no record: ${frame}`);
      }
      this.shown.push(line);
    }
  }

  async report({ facts, unread }: DriverResult): Promise<void> {
    if (unread !== undefined) {
      throw new Error(unread);
    }
    for (const fact of facts) {
      this.facts.push(fact);
      this.seq += 1;
      this.show(await this.session.onStream({ kind: "fact", child: 1, seq: this.seq, at: this.seq, fact }));
    }
  }

  async sends(uuid: string): Promise<void> {
    const message = { role: "user", content: messageText(uuid) };
    this.show(await this.session.onClient(`${JSON.stringify({ type: "user", uuid, message })}\n`));
  }

  async hears(fact: SessionFact | JsonRecord): Promise<void> {
    await this.report(
      await this.adapter.driver.receive({ generation: 1, chunk: `${JSON.stringify(fact)}\n` }),
    );
  }

  /** The bridge is gone. */
  async ends(): Promise<void> {
    await this.report(await this.adapter.driver.replace(2));
    this.show(await this.session.close());
  }

  contradiction(): string | undefined {
    try {
      holdTogether(this.adapter, this.facts);
    } catch (error: unknown) {
      if (error instanceof Error) {
        return error.message;
      }
      throw error;
    }
    return undefined;
  }
}

async function openReplay(): Promise<Replay> {
  const { catalog } = agyAdapter(OWNER);
  const opened = await openTranslator(desktopTranslator(), {
    source: "agy",
    sessionId: "desktop-session",
    actor: OWNER,
    generation: 1,
    catalog,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const replay = new Replay(opened.session);
  await replay.adapter.driver.initialize(1);
  return replay;
}

/** The run told again to the other route, and what each had told Desktop when all was quiet and when all was over. */
async function toldAgain(trace: Trace, recorded: readonly Recorded[]): Promise<BothRoutes> {
  const displayOf = createDisplayReader();
  const replay = await openReplay();
  const drawn: JsonRecord[] = [];
  const told = (): Told => ({
    bridge: answersIn(drawn),
    translator: answersIn(replay.shown),
  });
  let quiet = told();
  let next = 0;
  for (const [at, event] of trace.entries()) {
    for (let due = recorded[next]; due !== undefined && due.at <= at; due = recorded[next]) {
      next += 1;
      await replay.hears(due.fact);
    }
    if (event.kind === "user") {
      await replay.sends(event.uuid);
    } else if (event.kind === "frame") {
      drawn.push(event.line);
      const display = displayOf(event.line);
      if (display !== undefined) {
        await replay.hears(display);
      }
    } else if (event.kind === "ops_end") {
      quiet = told();
    }
  }
  for (const { fact } of recorded.slice(next)) {
    await replay.hears(fact);
  }
  await replay.ends();
  return { quiet, over: told(), misshown: misshownIn(replay.shown), contradiction: replay.contradiction() };
}

/** Runs `ops` through the session, and tells what each route made of it. */
async function runBothRoutes(ops: readonly ModelOp[], flags?: LaunchFlags): Promise<BothRoutes> {
  const recorded: Recorded[] = [];
  let world: ModelWorld | undefined;
  const run = startModelRun(flags, {
    observeInteraction: (fact: SessionFact): void => {
      recorded.push({ at: world?.trace.length ?? 0, fact });
    },
  });
  ({ world } = run);
  for (const op of ops) {
    applyOp(run, op);
    await settle(run.world);
  }
  run.world.trace.push({ kind: "ops_end" });
  await closeAndSettle(run.world);
  return await toldAgain(run.world.trace, recorded);
}

export { runBothRoutes };
