import { isOfferedDesktopModel } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { type AgentStand, type PickerReply, pickerRepliesOf } from "./_acp-session-config-ledger.ts";
import { openConfigsOf } from "./_acp-session-config-opens.ts";
import { isResultShownAfterTaken } from "./_acp-session-config-shown.ts";

/*
 * The model picker's situations the generated model must reach, each read from a run's trace: a model `agy` offers and
 * an effort chosen from each state a session can be in, and every way `agy` refuses one, so a run that never reaches
 * the picker's requests or `agy`'s refusals fails the coverage check (`_acp-session-model-coverage.ts`).
 */

const CONFIG_SITUATIONS = [
  "a model agy offers, chosen while a turn runs",
  "a model agy offers, chosen after agy exited",
  "a model agy offers, chosen after an open failed",
  "a model agy offers, chosen before initialize",
  "a model agy offers, chosen during an open",
  "an effort chosen while a turn runs",
  "an effort chosen after agy exited",
  "an effort chosen after an open failed",
  "an effort chosen during an open",
  "a model agy offers, chosen while work runs in the background",
  "a model agy refused at open",
  "an effort the running agy does not have, said as the next turn begins",
  "an effort agy refused at open, and a message then run on that agy",
  "an effort Desktop launched with, refused at the first open",
  "settings read while agy runs",
  "settings read with no agy running",
  "a turn's result after a model was taken",
] as const;
type ConfigSituation = (typeof CONFIG_SITUATIONS)[number];

const STANDS: ReadonlyMap<AgentStand, string> = new Map<AgentStand, string>([
  ["turn running", "while a turn runs"],
  ["agy exited", "after agy exited"],
  ["open failed", "after an open failed"],
  ["before initialize", "before initialize"],
  ["open in flight", "during an open"],
]);

const SITUATION_TEXTS: ReadonlySet<string> = new Set(CONFIG_SITUATIONS);

function isSituation(text: string): text is ConfigSituation {
  return SITUATION_TEXTS.has(text);
}

/** A model `agy` offers was taken by an `agy` with work in the background. */
function isTakenBesideWork(trace: Trace, reply: PickerReply): boolean {
  const isWorking = trace.slice(0, reply.at).findLast((event) => event.kind === "background")?.isRunning;
  return (
    isWorking === true &&
    reply.subtype === "set_model" &&
    reply.isSuccess &&
    reply.holding !== undefined &&
    isOfferedDesktopModel(reply.value)
  );
}

/** What a picker request was, and the state it came in: a situation's text when that is one. */
function requestTextOf(reply: PickerReply): string {
  const stand = STANDS.get(reply.stand) ?? "";
  if (reply.subtype === "set_model" && isOfferedDesktopModel(reply.value)) {
    return `a model agy offers, chosen ${stand}`;
  }
  if (reply.subtype === "effort") {
    return `an effort chosen ${stand}`;
  }
  if (reply.subtype !== "get_settings") {
    return "";
  }
  if (reply.isSuccess) {
    return "settings read while agy runs";
  }
  return "settings read with no agy running";
}

function requestSituations(trace: Trace, reached: Set<ConfigSituation>): void {
  const replies = pickerRepliesOf(trace);
  if (isResultShownAfterTaken(trace, replies)) {
    reached.add("a turn's result after a model was taken");
  }
  for (const reply of replies) {
    const text = requestTextOf(reply);
    if (isSituation(text)) {
      reached.add(text);
    }
    if (isTakenBesideWork(trace, reply)) {
      reached.add("a model agy offers, chosen while work runs in the background");
    }
  }
}

/** The effort refused at `at` was the first open's, asked for before Desktop chose any effort: a launch flag. */
function isLaunchEffort(trace: Trace, at: number, launch: number): boolean {
  const before = trace.slice(0, at);
  const isFirstLaunch = !before.some((event) => event.kind === "config" && event.launch !== launch);
  const hasChosen = before.some(
    (event) => event.kind === "control" && event.request.subtype === "apply_flag_settings",
  );
  return isFirstLaunch && !hasChosen;
}

/**
 * Whether the config event at `at` is an open's own request, refused: for `model`, the open failing on the model it
 * asked for (`applyInitialConfig`), which Desktop sees as `agy` not starting.
 */
function isRefusedAtOpen(trace: Trace, at: number): boolean {
  const event = trace[at];
  return event?.kind === "config" && event.refusal !== undefined && openConfigsOf(trace).has(at);
}

/** The situation a refusal reaches, by what was refused, where, and whether `agy` then ran a message. */
const REFUSAL_SITUATIONS: ReadonlyMap<string, ConfigSituation> = new Map<string, ConfigSituation>([
  ["model at open", "a model agy refused at open"],
  ["effort at a turn's start", "an effort the running agy does not have, said as the next turn begins"],
  ["effort at open, then run", "an effort agy refused at open, and a message then run on that agy"],
]);

function refusalSituationOf(trace: Trace, at: number): ConfigSituation | undefined {
  const event = trace[at];
  if (event?.kind !== "config") {
    return undefined;
  }
  let stage = "at a turn's start";
  if (isRefusedAtOpen(trace, at)) {
    stage = "at open";
  }
  const isRunAfter = trace
    .slice(at)
    .some((later) => later.kind === "prompt" && later.launch === event.launch);
  let key = `${event.option} ${stage}`;
  if (isRunAfter && key === "effort at open") {
    key = `${key}, then run`;
  }
  return REFUSAL_SITUATIONS.get(key);
}

function refusalSituations(trace: Trace, reached: Set<ConfigSituation>): void {
  for (const [at, event] of trace.entries()) {
    if (event.kind === "config" && event.refusal !== undefined) {
      const isModel = event.option === "model";
      const situation = refusalSituationOf(trace, at);
      if (situation !== undefined) {
        reached.add(situation);
      }
      if (!isModel && isRefusedAtOpen(trace, at) && isLaunchEffort(trace, at, event.launch)) {
        reached.add("an effort Desktop launched with, refused at the first open");
      }
    }
  }
}

/** The picker situations one run reached. */
function configSituationsOf(trace: Trace): ReadonlySet<ConfigSituation> {
  const reached = new Set<ConfigSituation>();
  requestSituations(trace, reached);
  refusalSituations(trace, reached);
  return reached;
}

export { CONFIG_SITUATIONS, configSituationsOf };
