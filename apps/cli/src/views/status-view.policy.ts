import { scopeText } from "@seatd/protocol/changed-scope";
import { assessedActivityState } from "@seatd/protocol/status-activity";
import type {
  StatusActivity,
  StatusEpisode,
  StatusPressure,
  StatusResult,
} from "@seatd/protocol/verb-results-status";
import { type Field, fieldLines, panel } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line, Piece } from "../style/rich-line.types.ts";
import { stateWord } from "../style/state-tone.policy.ts";
import { spanText } from "./age-text.policy.ts";
import { launchFields } from "./launch-view.policy.ts";
import { classificationFields } from "./seat-facts-view.policy.ts";

/** How far the last assistant text sits in from the rows' labels. */
const LAST_TEXT_INDENT = "    ";

function isoTime(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

/** Where a row's facts came from, after the facts. */
function sourceTag(source: string): Piece[] {
  return ["  ", toned("dim", `[${source}]`)];
}

/** The screen: its hash, or that there is none, and a warning when output never reached it. */
function screenValue(screen: StatusResult["screen"]): Piece[] {
  if (screen === undefined) {
    return ["none"];
  }
  if (screen.isIncomplete === true) {
    return [screen.hash, "  ", toned("warn", "output missing; may not match the terminal")];
  }
  return [screen.hash];
}

/**
 * What a person reads for each input refusal the daemon names. `holderLost` is the one that may have typed part of
 * the input, so it says so: the reader looks at the terminal before sending again. A reason this build does not know
 * is shown as the daemon named it.
 */
const REFUSAL_WORDS: ReadonlyMap<string, string> = new Map([
  ["holderBacklogged", "holder not reading"],
  ["holderUnreachable", "holder unreachable"],
  ["holderDetached", "holder connection ending"],
  ["holderLost", "lost mid-send, may be typed"],
  ["terminalClosed", "terminal closed"],
  ["tooLarge", "too large"],
]);

function refusalWords(reason: string): string {
  return REFUSAL_WORDS.get(reason) ?? reason;
}

/**
 * The pressure on the seat's run, as a warning: input refused now and why, input refused since the run began by
 * reason, and how often the holder dropped its output. Each part only when the daemon reported it.
 */
function pressureText(pressure: StatusPressure): string {
  const parts: string[] = [];
  if (pressure.inputBlocked !== undefined) {
    parts.push(`input refused now: ${refusalWords(pressure.inputBlocked)}`);
  }
  if (pressure.inputRefused !== undefined) {
    const counts = pressure.inputRefused
      .map((entry) => `${refusalWords(entry.reason)} ${entry.count}`)
      .join(", ");
    parts.push(`input refused this run: ${counts}`);
  }
  if (pressure.outputGaps !== undefined) {
    parts.push(`output dropped this run: ${pressure.outputGaps}`);
  }
  return parts.join("; ");
}

/** The process: its pid, or that there is none, and whether it runs, in the seat's scope or another, or how it ended. */
function processValue(result: StatusResult): Piece[] {
  const section = result.process;
  let pid = "no pid, ";
  if (section.pid !== undefined) {
    pid = `pid ${section.pid}, `;
  }
  if (!section.hasExited) {
    return [pid, stateWord("running"), scopeText(result)];
  }
  if (section.exitCode !== undefined) {
    return [pid, stateWord("exited"), ` ${section.exitCode}`];
  }
  if (section.signal === undefined) {
    return [pid, stateWord("exited")];
  }
  return [pid, toned("bad", "ended"), ` by ${section.signal}`];
}

/**
 * The declaration. A row the daemon holds but cannot read says so, so it is not taken for a seat that was
 * never declared. A source this build does not know, with no declaration to show, says that, and is not taken
 * for "none" either.
 */
function declarationText(result: StatusResult): string {
  const { declaration } = result;
  if (declaration !== undefined) {
    return `${declaration.provider} ${declaration.workDir}, model ${declaration.model ?? "-"}, effort ${declaration.effort}`;
  }
  if (result.declarationSource === "damaged") {
    return "stored but cannot be read";
  }
  if (result.declarationSource === "unknown") {
    return "unknown";
  }
  return "none";
}

/** The episode: its label and when it started, or "none" where the daemon had no episode. */
function episodeText(episode: StatusEpisode | undefined): string {
  if (episode === undefined) {
    return "none";
  }
  return `${episode.label ?? "unlabeled"}, started ${isoTime(episode.startedAt)}`;
}

/** The activity rows: its state and source, and the evidence behind it. */
function activityFields(activity: StatusActivity): Field[] {
  const fields: Field[] = [
    { label: "activity", value: [stateWord(assessedActivityState(activity)), ...sourceTag(activity.source)] },
  ];
  const { evidence } = activity;
  if (evidence === undefined) {
    return fields;
  }
  fields.push(
    { label: "evidence", value: [evidence.reason] },
    {
      label: "observation",
      value: [
        `${evidence.processCount} processes, ${evidence.coverage} coverage, sampled ${isoTime(evidence.sampledAt)}`,
      ],
    },
    ...evidence.uncertainties.map(
      (uncertainty): Field => ({ label: "uncertainty", value: [toned("warn", uncertainty)] }),
    ),
  );
  return fields;
}

function outputField(result: StatusResult): Field | undefined {
  if (result.process.hasExited) {
    return undefined;
  }
  const lastOutputAt = result.lastOutputAt ?? result.activity?.lastOutputAt;
  const silenceMs = result.silenceMs ?? result.activity?.silenceMs;
  if (lastOutputAt === undefined && silenceMs === undefined) {
    return undefined;
  }
  const parts: string[] = [];
  if (silenceMs !== undefined) {
    parts.push(`silent ${spanText({ at: 0, now: silenceMs })}`);
  }
  if (lastOutputAt !== undefined) {
    parts.push(`last ${isoTime(lastOutputAt)}`);
  }
  return { label: "output", value: [parts.join(", ")] };
}

/** Every row of the panel, each tagged with where its facts came from. */
function statusFields(result: StatusResult, now: number | undefined): Field[] {
  const fields: Field[] = [];
  if (result.activity !== undefined) {
    fields.push(...activityFields(result.activity));
  }
  const output = outputField(result);
  if (output !== undefined) {
    fields.push(output);
  }
  fields.push(
    { label: "process", value: [...processValue(result), ...sourceTag(result.processSource)] },
    { label: "screen", value: [...screenValue(result.screen), ...sourceTag(result.screenSource)] },
  );
  if (result.pressure !== undefined) {
    fields.push({ label: "pressure", value: [toned("warn", pressureText(result.pressure))] });
  }
  fields.push(
    { label: "episode", value: [episodeText(result.episode), ...sourceTag(result.episodeSource)] },
    { label: "declaration", value: [declarationText(result), ...sourceTag(result.declarationSource)] },
  );
  if (result.work !== undefined) {
    fields.push({ label: "work", value: [result.work] });
  }
  fields.push(...classificationFields(result));
  if (result.launch !== undefined) {
    fields.push(...launchFields(result.launch, now));
  }
  fields.push({ label: "last", value: [toned("dim", `[${result.lastAssistant.source}]`)] });
  return fields;
}

/** The last assistant text, a line of the block for each of its lines, set in under the rows. */
function lastTextLines(text: string): Block {
  if (text === "") {
    return [];
  }
  return text.split("\n").map((line): Line => [LAST_TEXT_INDENT, line]);
}

/**
 * `status` as a person reads it: a panel headed by the seat and its activity, aligned rows that each name
 * their source, and the last assistant text in an indented block. The panel is as wide as the look allows,
 * so a long value is cut with an ellipsis rather than pushed past the terminal's edge. What the seat runs, where,
 * who started it and since when come before the last text, so a seat whose program draws nothing still reads as
 * what it is; `now` turns its start into an age.
 */
export function statusBlock(
  result: StatusResult,
  look: Look,
  options: { readonly now?: number | undefined } = {},
): Block {
  const title: Piece[] = [toned("name", result.seat)];
  if (result.activity !== undefined) {
    title.push(` ${glyphsOf(look).dot} `, stateWord(assessedActivityState(result.activity)));
  }
  const body = [
    ...fieldLines(statusFields(result, options.now)),
    ...lastTextLines(result.lastAssistant.text),
  ];
  return panel({ title, body, look });
}
