import { hostSessionOf } from "./pipe-host-session.policy.ts";
import type { PipeRunDeps } from "./pipe-run.types.ts";
import {
  claimNameOf,
  claimOf,
  intentOf,
  isIntentName,
  type KeptIntent,
  RECORD_TTL_MS,
} from "./pipe-start-intent.policy.ts";
import { intentFor, isFirstLaunch, launchWith, notesSessionsOf } from "./pipe-start-launch.policy.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * The first thing the launcher of a session Claude Desktop has just started does (32-pipe-seats.md section 2.1):
 * it takes the intent the session that asked for it left (`pipe-start-intent.policy.ts`) and puts the model and
 * effort asked in place of Desktop's on its own launch, before seatd is asked for a seat and before any program
 * starts. So the session's first program is the one for the model asked, and nothing is stopped, cleared or sent
 * again to get there. It leaves a claim saying what it started on, for the asking session's launcher to read.
 */

/** Where Claude Desktop names the session a launcher is started for: the title its `start_session` call gave. */
const SESSION_NAME_VARIABLE = "CLAUDE_CODE_SESSION_NAME";

/** Every intent still in force, after the records past their time are removed. */
function keptIntents(store: StartRecordStore, nowMs: number): KeptIntent[] {
  const kept: KeptIntent[] = [];
  for (const name of store.names()) {
    const text = store.read(name) ?? "";
    if (isIntentName(name)) {
      const intent = intentOf(text);
      if (intent !== undefined && intent.expiresAtMs > nowMs) {
        kept.push({ name, intent });
      } else if (intent !== undefined) {
        store.remove(name);
      }
    } else if ((claimOf(text)?.expiresAtMs ?? nowMs) < nowMs) {
      store.remove(name);
    }
  }
  return kept;
}

/**
 * The arguments this launch's program starts by: Desktop's own, or, when another session's `start_session` call
 * left an intent for this session, those with the model and effort it asked for. Only one launch ever takes an
 * intent: removing its record is the claim.
 */
function startArgsOf(
  deps: Pick<PipeRunDeps, "env" | "err" | "now" | "startRecords">,
  args: readonly string[],
): readonly string[] {
  const child = hostSessionOf(deps.env);
  const title = deps.env[SESSION_NAME_VARIABLE]?.trim() ?? "";
  const store = deps.startRecords;
  if (child === undefined || store === undefined || title === "" || !isFirstLaunch(args)) {
    return args;
  }
  const nowMs = deps.now?.() ?? Date.now();
  const taken = intentFor(keptIntents(store, nowMs), { child, title, notes: notesSessionsOf(args) });
  if (taken === undefined || !store.remove(taken.name)) {
    return args;
  }
  const { asker } = taken.intent;
  const launch = launchWith(taken.intent, args);
  const claim = { asker, child, ...launch.claim, expiresAtMs: nowMs + RECORD_TTL_MS };
  if (!store.write(claimNameOf(asker, child), JSON.stringify(claim))) {
    deps.err(`seatd-pipe: could not tell session ${asker} what session ${child} started on`);
  }
  const { setModel, setEffort, insteadOf } = launch.claim;
  if (setModel !== undefined) {
    deps.err(
      `seatd-pipe: session ${child} starts on "${setModel}", which session ${asker} asked for, in place of "${insteadOf ?? "no model"}"`,
    );
  }
  if (setEffort !== undefined) {
    deps.err(`seatd-pipe: session ${child} starts at ${setEffort} effort, which session ${asker} asked for`);
  }
  return launch.args;
}

export { startArgsOf };
