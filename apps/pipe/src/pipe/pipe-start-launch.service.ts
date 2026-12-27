import { hostSessionOf } from "./pipe-host-session.policy.ts";
import { modelOfArgs } from "./pipe-model-switch.policy.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { PipeRunDeps } from "./pipe-run.types.ts";
import {
  CLAIM_TTL_MS,
  expiryOf,
  intentOf,
  isRecordFor,
  isRecordOf,
  type KeptIntent,
  kindOf,
  recordNameOf,
  STARTED_TTL_MS,
  type StartClaim,
} from "./pipe-start-intent.policy.ts";
import {
  cardFor,
  hasUnansweredCall,
  isFirstLaunch,
  type Launch,
  launchWith,
  notesSessionsOf,
} from "./pipe-start-launch.policy.ts";
import { effortOfArgs, pickerFormOf } from "./pipe-start-model.policy.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * The first thing the launcher of a session Claude Desktop has just started does (docs/architecture.md section 2.1):
 * it takes what the session that asked for it left (`pipe-start-intent.policy.ts`) and puts the model and effort
 * asked on its own launch, before seatd is asked for a seat and before any program starts. So the session's first
 * program is the one for the model asked, and nothing is stopped, cleared or sent again to get there. It leaves a
 * claim saying what it started on, for the asking session's launcher to read. Nothing here can keep a session from
 * starting: whatever goes wrong is said, and the session starts as Desktop launched it.
 */

/** Where Claude Desktop names the session a launcher is started for: the title its `start_session` call gave. */
const SESSION_NAME_VARIABLE = "CLAUDE_CODE_SESSION_NAME";
/**
 * How long a new session waits for what its caller addresses to it, while a call of its family is unanswered.
 * Desktop launches the session and then answers the call, and for a session it gives a worktree it first counts the
 * commits the worktree lacks, for six seconds at most (`G1` beside `q1` in its bundle). The wait is longer than
 * that by the time an answer takes to pass a busy caller's launcher, so an answer still to come is never taken
 * for none. It ends the moment the call is answered, so only a call whose launcher died keeps a session this long.
 */
const ADDRESS_WAIT_MS = 10_000;
const ADDRESS_LOOK_MS = 50;

type StartDeps = Pick<PipeRunDeps, "env" | "err" | "now" | "sleep" | "startRecords">;

interface Look extends Launch {
  readonly store: StartRecordStore;
  readonly nowMs: number;
  sleep(milliseconds: number): Promise<void>;
}

/** What a look at the records found for a launch. */
type Found =
  | { readonly kind: "addressed"; readonly record: KeptIntent }
  | { readonly kind: "unanswered" }
  | { readonly kind: "none"; readonly kept: readonly KeptIntent[] };

const TAKEN_KINDS = ["notice", "addressed", "card"] as const;

/**
 * Every notice, addressed record and card still in force. With `isSweeping`, every record past its time, of any
 * kind, is removed on the way: done once a launch, not at each look of a wait.
 */
function keptRecords(store: StartRecordStore, nowMs: number, isSweeping = false): KeptIntent[] {
  const kept: KeptIntent[] = [];
  for (const name of store.names()) {
    const kind = TAKEN_KINDS.find((taken) => taken === kindOf(name));
    if (kind !== undefined || isSweeping) {
      const text = store.read(name);
      const intent = intentOf(text ?? "");
      if (text !== undefined && (expiryOf(text) ?? 0) <= nowMs) {
        store.remove(name);
      } else if (intent !== undefined && kind !== undefined) {
        kept.push({ name, kind, intent });
      }
    }
  }
  return kept;
}

function addressedIn(kept: readonly KeptIntent[], child: string): KeptIntent | undefined {
  return kept.find(({ name }) => isRecordFor(name, "addressed", child));
}

/**
 * Looks for what is addressed to this session, waiting while a call of its family is unanswered: the caller's
 * launcher addresses its record when Desktop's answer names the session, which can be a moment after the session's
 * own launcher started.
 */
async function lookFor(look: Look, leftMs: number): Promise<Found> {
  const kept = keptRecords(look.store, look.nowMs, leftMs === ADDRESS_WAIT_MS);
  const mine = addressedIn(kept, look.child);
  if (mine !== undefined) {
    return { kind: "addressed", record: mine };
  }
  if (!hasUnansweredCall(kept, look)) {
    // A caller addresses its record before it withdraws its notice: one more look cannot miss it.
    const late = addressedIn(keptRecords(look.store, look.nowMs), look.child);
    if (late !== undefined) {
      return { kind: "addressed", record: late };
    }
    return { kind: "none", kept };
  }
  if (leftMs <= 0) {
    return { kind: "unanswered" };
  }
  await look.sleep(ADDRESS_LOOK_MS);
  return await lookFor(look, leftMs - ADDRESS_LOOK_MS);
}

/**
 * A card's record with the model its proposer runs on now, when the proposer's launcher has said: Desktop starts a
 * card's session on that model when it drops the one asked, whatever the proposer ran on when it proposed.
 */
function withProposerNow(store: StartRecordStore, card: KeptIntent): KeptIntent {
  const now = intentOf(store.read(recordNameOf("self", card.intent.asker, "now")) ?? "");
  if (now === undefined) {
    return card;
  }
  const { askerModel, askerEffort } = now;
  return { ...card, intent: { ...card.intent, askerModel, askerEffort } };
}

/** The record this launch may take: what is addressed to it, else the one waiting card that can only be its own. */
function recordFor(deps: StartDeps, found: Found, launch: Launch): KeptIntent | undefined {
  if (found.kind === "addressed") {
    return found.record;
  }
  if (found.kind === "unanswered") {
    deps.err(
      `seatd-pipe: session ${launch.child} starts as Desktop launched it: a start_session call that may be the one that started it was not answered within ${ADDRESS_WAIT_MS}ms`,
    );
    return undefined;
  }
  const { card, rivals } = cardFor(found.kept, launch);
  if (rivals > 0) {
    deps.err(
      `seatd-pipe: session ${launch.child} starts as Desktop launched it: ${rivals} waiting cards share its title and ask for different models, and a card's start does not say which it is`,
    );
  }
  if (card === undefined || deps.startRecords === undefined) {
    return undefined;
  }
  return withProposerNow(deps.startRecords, card);
}

/** What a launch started by, and what it says of that: the claim its caller reads, when anything was asked. */
interface StartedBy {
  readonly args: readonly string[];
  readonly claim?: Omit<StartClaim, "expiresAtMs">;
}

/** Starts by `taken`, the record this launch took, leaving the claim its caller reads. */
function startBy(
  deps: StartDeps,
  taken: KeptIntent,
  launch: { readonly child: string; readonly args: readonly string[]; readonly nowMs: number },
): StartedBy {
  const { child, args, nowMs } = launch;
  const { intent } = taken;
  if (intent.model === undefined && intent.effort === undefined) {
    return { args };
  }
  const { asker } = intent;
  const started = launchWith(intent, args);
  const said = { asker, child, ...started.claim };
  const claim = { ...said, expiresAtMs: nowMs + CLAIM_TTL_MS };
  if (deps.startRecords?.write(recordNameOf("claim", asker, child), JSON.stringify(claim)) !== true) {
    deps.err(`seatd-pipe: could not tell session ${asker} what session ${child} started on`);
  }
  const { setModel, setEffort, insteadOf } = started.claim;
  if (setModel !== undefined) {
    deps.err(
      `seatd-pipe: session ${child} starts on "${setModel}", which session ${asker} asked for, in place of "${insteadOf ?? "no model"}"`,
    );
  }
  if (setEffort !== undefined) {
    deps.err(`seatd-pipe: session ${child} starts at ${setEffort} effort, which session ${asker} asked for`);
  }
  return { args: started.args, claim: said };
}

/** The model a launch's arguments start a program on, as the picker lists it. */
function runModelOf(args: readonly string[]): string | undefined {
  const model = modelOfArgs(args);
  if (model === undefined) {
    return undefined;
  }
  return pickerFormOf(model);
}

/** Whether an earlier launch of the session `child` left its mark: its first launch is over. */
function hasStarted(store: StartRecordStore, child: string): boolean {
  return store.names().some((name) => isRecordOf(name, "started", child));
}

async function argsBy(deps: StartDeps, args: readonly string[]): Promise<readonly string[]> {
  const child = hostSessionOf(deps.env);
  const store = deps.startRecords;
  // Only a session's first launch starts on what was left for it.
  if (child === undefined || store === undefined || !isFirstLaunch(args) || hasStarted(store, child)) {
    return args;
  }
  const nowMs = deps.now?.() ?? Date.now();
  const title = deps.env[SESSION_NAME_VARIABLE]?.trim() ?? "";
  const launch: Launch = { child, title, notes: notesSessionsOf(args) };
  const found = await lookFor({ ...launch, store, nowMs, sleep: deps.sleep }, ADDRESS_WAIT_MS);
  const taken = recordFor(deps, found, launch);
  let started: StartedBy = { args };
  // Removing a record is taking it: only one launch is ever told it did.
  if (taken !== undefined && store.remove(taken.name)) {
    started = startBy(deps, taken, { child, args, nowMs });
  }
  // This session's first launch is over, said after its claim: whatever is addressed to it from now on
  // waits for its first turn to end (`pipe-start-late.service.ts`). The mark says again what the claim says, so a caller that finds the mark and no claim, because the
  // claim could not be written, still reads what the session started on; a mark that says nothing means the
  // session started without what was asked.
  const ranOn = { runsOn: runModelOf(started.args), runsAt: effortOfArgs(started.args) };
  const mark = JSON.stringify({ ...ranOn, ...started.claim, child, expiresAtMs: nowMs + STARTED_TTL_MS });
  store.write(recordNameOf("started", child, "first"), mark);
  return started.args;
}

/**
 * The arguments this launch's program starts by: Desktop's own, or, when another session's `start_session` call
 * left a model or effort for this session, those with what it asked for.
 */
async function startArgsOf(deps: StartDeps, args: readonly string[]): Promise<readonly string[]> {
  try {
    return await argsBy(deps, args);
  } catch (error: unknown) {
    deps.err(
      `seatd-pipe: the start records could not be used, so this session starts as Desktop launched it: ${describeError(error)}`,
    );
    return args;
  }
}

export { startArgsOf };
