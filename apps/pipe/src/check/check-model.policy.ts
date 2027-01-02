import { desktopModelOf, parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { AgentCheck } from "./check-data.types.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The models a run changes between, read from the run itself and never named here: those the translator offered Desktop
 * when the session opened, which is what the person's picker shows, and the one in force, which is the launch's (the
 * check data's `launch`) until a change of it is answered with success. A change goes to the first model offered that is
 * not the one in force and takes an effort. One that takes none, as agy's orchestrators, runs its steps on another model,
 * and the transcript names that one, so it could not be told from a change that was not made. An agent that offers
 * the model in force and no other that takes an effort has none to change to; any other list with nothing to pick, an
 * empty one or one without the model in force, is a picker that is broken.
 */

/** A model as Desktop is offered it: its picker value, the name the picker shows it under, and the efforts it takes. */
interface OfferedModel {
  readonly model: string;
  readonly shown: string;
  readonly efforts: readonly string[];
}

/** What the session runs on, as Desktop names it. */
interface Settings {
  readonly model: string | undefined;
  readonly effort: string | undefined;
}

/** A change of model, and of effort where one is asked for with it. */
interface Pick {
  readonly model: string;
  readonly effort: string | undefined;
}

function answersOf(timeline: readonly Observation[]): readonly JsonRecord[] {
  return timeline
    .filter((seen) => seen.source === "desktopOut" && seen.record.type === "control_response")
    .map((seen) => recordField(seen.record, "response"))
    .filter((answer): answer is JsonRecord => answer !== undefined);
}

function textsOf(values: readonly unknown[]): readonly string[] {
  return values.filter((value): value is string => typeof value === "string");
}

/** The models Desktop was offered as the session opened; undefined until it was. */
function offeredModels(timeline: readonly Observation[]): readonly OfferedModel[] | undefined {
  const opened = answersOf(timeline)
    .map((answer) => recordField(answer, "response"))
    .find((response) => response !== undefined && Array.isArray(response.models));
  if (opened === undefined) {
    return undefined;
  }
  return arrayField(opened, "models")
    .filter(isJsonRecord)
    .flatMap((entry) => {
      const model = stringField(entry, "value");
      if (model === undefined) {
        return [];
      }
      const shown = stringField(entry, "displayName") ?? model;
      return [{ model, shown, efforts: textsOf(arrayField(entry, "supportedEffortLevels")) }];
    });
}

/** The settings in force: the launch's, then each change Desktop asked for that was answered with success. */
function settingsInForce(timeline: readonly Observation[], check: AgentCheck): Settings {
  const taken = new Set(
    answersOf(timeline)
      .filter((answer) => answer.subtype === "success")
      .map((answer) => stringField(answer, "request_id")),
  );
  let settings: Settings = parseClaudeArgs(check.launch);
  for (const { source, record } of timeline) {
    if (source === "desktopIn" && taken.has(stringField(record, "request_id"))) {
      const request = recordField(record, "request");
      settings = {
        model: stringField(request, "model") ?? settings.model,
        effort: stringField(recordField(request, "settings"), "effortLevel") ?? settings.effort,
      };
    }
  }
  return settings;
}

/** The model in force as `before` was seen, at its effort: what a change dropped there leaves the session on. */
function pickInForce(
  timeline: readonly Observation[],
  input: { readonly check: AgentCheck; readonly before: Observation },
): Pick | undefined {
  const upTo = timeline.slice(0, timeline.indexOf(input.before));
  const { model, effort } = settingsInForce(upTo, input.check);
  if (model === undefined) {
    return undefined;
  }
  return { model, effort };
}

/** The change to ask for: another model than the one in force, that takes an effort, and with `isEffortToo` another of its efforts. */
function nextPick(
  timeline: readonly Observation[],
  input: { readonly check: AgentCheck; readonly isEffortToo: boolean },
): Pick | undefined {
  const now = settingsInForce(timeline, input.check);
  const other = offeredModels(timeline)?.find(
    ({ model, efforts }) => model !== now.model && efforts.length > 0,
  );
  if (other === undefined) {
    return undefined;
  }
  let effort: string | undefined;
  if (input.isEffortToo) {
    effort = other.efforts.find((level) => level !== now.effort);
  }
  return { model: other.model, effort };
}

/** The name the person's picker shows `model` under, which is what a card says of it; its value where none is offered. */
function shownModel(timeline: readonly Observation[], model: string): string {
  return offeredModels(timeline)?.find((offered) => offered.model === model)?.shown ?? model;
}

/** Whether Desktop is offered the model in force, and no other that a change could go to. */
function hasNoOther(timeline: readonly Observation[], check: AgentCheck): boolean {
  const inForce = settingsInForce(timeline, check).model;
  const isOffered = (offeredModels(timeline) ?? []).some(({ model }) => model === inForce);
  return isOffered && nextPick(timeline, { check, isEffortToo: false }) === undefined;
}

/** Whether `ran`, the agent's own name for what ran a step, is the model picked, at the effort picked with it. */
function isRunBy(
  ran: string,
  input: { readonly timeline: readonly Observation[]; readonly pick: Pick },
): boolean {
  const { model, effort } = input.pick;
  const name = desktopModelOf(ran);
  if (effort !== undefined) {
    return name === `${model}-${effort}`;
  }
  const efforts = offeredModels(input.timeline)?.find((offered) => offered.model === model)?.efforts ?? [];
  return name === model || efforts.some((level) => name === `${model}-${level}`);
}

export type { Pick };
export { hasNoOther, isRunBy, nextPick, offeredModels, pickInForce, shownModel };
