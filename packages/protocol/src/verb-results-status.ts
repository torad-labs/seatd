import { isJsonObjectValue, strictOptionalBooleanField } from "./field-readers.ts";
import type { IsolationSummary } from "./isolation.types.ts";
import { readIsolation } from "./isolation-summary.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  isNumber,
  isString,
  type OrUnknown,
  objectOf,
  requireBoolean,
  requireMember,
  requireNullable,
  requireNumber,
  requireString,
  stringOrUndefined,
} from "./result-field-readers.ts";
import { readSeatLaunchSection, type SeatLaunchSection } from "./seat-launch.ts";
import { readStatusActivity, type StatusActivity } from "./status-activity.ts";

const STATUS_ACTIVITY_STATES = ["working", "idle", "waiting", "dead"] as const;
const STATUS_ACTIVITY_SOURCES = ["process", "profile", "output"] as const;
const STATUS_ACTIVITY_MEMBERS: Parameters<typeof readStatusActivity>[1] = {
  states: STATUS_ACTIVITY_STATES,
  sources: STATUS_ACTIVITY_SOURCES,
};

/**
 * A section the daemon always sends: an object read by its own reader, or null when the daemon had nothing
 * for it, which its `*Source` field then says.
 */
function requireSection<Section>(
  result: JsonObject,
  key: string,
  read: (section: JsonObject) => ParseResult<Section>,
): ParseResult<Section | undefined> {
  const value = result[key];
  if (value === undefined) {
    return malformed(`reply has no ${key}`);
  }
  if (value === null) {
    return ok(undefined);
  }
  if (!isJsonObjectValue(value)) {
    return malformed(`reply ${key} is not an object`);
  }
  return read(value);
}

function readStatusProcess(section: JsonObject): ParseResult<StatusProcess> {
  const pid = requireNullable(section, "pid", { isValue: isNumber });
  if (!pid.ok) {
    return pid;
  }
  const hasExited = requireBoolean(section, "hasExited");
  if (!hasExited.ok) {
    return hasExited;
  }
  const exitCode = requireNullable(section, "exitCode", { isValue: isNumber });
  if (!exitCode.ok) {
    return exitCode;
  }
  const signal = requireNullable(section, "signal", { isValue: isString });
  if (!signal.ok) {
    return signal;
  }
  return ok({ pid: pid.value, hasExited: hasExited.value, exitCode: exitCode.value, signal: signal.value });
}

function readStatusScreen(section: JsonObject): ParseResult<StatusScreen> {
  const hash = requireString(section, "hash");
  if (!hash.ok) {
    return hash;
  }
  // A malformed flag is refused rather than read as a whole screen: it exists to warn, and a lenient reading
  // would turn the warning off.
  const isIncomplete = strictOptionalBooleanField(section, "isIncomplete");
  if (!isIncomplete.ok) {
    return isIncomplete;
  }
  if (isIncomplete.value === true) {
    return ok({ hash: hash.value, isIncomplete: true });
  }
  return ok({ hash: hash.value });
}

function readStatusEpisode(section: JsonObject): ParseResult<StatusEpisode> {
  const label = requireNullable(section, "label", { isValue: isString });
  if (!label.ok) {
    return label;
  }
  const startedAt = requireNumber(section, "startedAt");
  if (!startedAt.ok) {
    return startedAt;
  }
  return ok({ label: label.value, startedAt: startedAt.value });
}

function readStatusDeclaration(section: JsonObject): ParseResult<StatusDeclaration> {
  const provider = requireString(section, "provider");
  if (!provider.ok) {
    return provider;
  }
  const workDir = requireString(section, "workDir");
  if (!workDir.ok) {
    return workDir;
  }
  const model = requireNullable(section, "model", { isValue: isString });
  if (!model.ok) {
    return model;
  }
  const effort = requireString(section, "effort");
  if (!effort.ok) {
    return effort;
  }
  return ok({ provider: provider.value, workDir: workDir.value, model: model.value, effort: effort.value });
}

function readStatusAssistant(section: JsonObject): ParseResult<StatusAssistant> {
  const text = requireString(section, "text");
  if (!text.ok) {
    return text;
  }
  const source = requireMember(section, "source", { members: STATUS_ASSISTANT_SOURCES });
  if (!source.ok) {
    return source;
  }
  return ok({ text: text.value, source: source.value });
}

function requireStatusAssistant(result: JsonObject): ParseResult<StatusAssistant> {
  const section = requireSection(result, "lastAssistant", readStatusAssistant);
  if (!section.ok) {
    return section;
  }
  if (section.value === undefined) {
    return malformed("reply has no lastAssistant");
  }
  return ok(section.value);
}

/** The fields appended after the sourced sections, each read as a daemon that predates it leaves it out. */
function appendedFieldsOf(result: JsonObject): Pick<StatusResult, "work" | "launch" | "isolation"> {
  return {
    isolation: readIsolation(result.isolation),
    work: stringOrUndefined(result, "work"),
    launch: readSeatLaunchSection(result),
  };
}

function readStatusFields(result: JsonObject): ParseResult<StatusResult> {
  const seat = requireString(result, "seat");
  if (!seat.ok) {
    return seat;
  }
  const process = requireSection(result, "process", readStatusProcess);
  if (!process.ok) {
    return process;
  }
  if (process.value === undefined) {
    return malformed("reply has no process");
  }
  const processSource = requireMember(result, "processSource", { members: ["process"] as const });
  if (!processSource.ok) {
    return processSource;
  }
  const screen = requireSection(result, "screen", readStatusScreen);
  if (!screen.ok) {
    return screen;
  }
  const screenSource = requireMember(result, "screenSource", { members: ["screen", "none"] as const });
  if (!screenSource.ok) {
    return screenSource;
  }
  const episode = requireSection(result, "episode", readStatusEpisode);
  if (!episode.ok) {
    return episode;
  }
  const episodeSource = requireMember(result, "episodeSource", {
    members: ["episode", "none"] as const,
  });
  if (!episodeSource.ok) {
    return episodeSource;
  }
  const declaration = requireSection(result, "declaration", readStatusDeclaration);
  if (!declaration.ok) {
    return declaration;
  }
  const declarationSource = requireMember(result, "declarationSource", {
    members: STATUS_DECLARATION_SOURCES,
  });
  if (!declarationSource.ok) {
    return declarationSource;
  }
  const lastAssistant = requireStatusAssistant(result);
  if (!lastAssistant.ok) {
    return lastAssistant;
  }
  const activity = readStatusActivity(result, STATUS_ACTIVITY_MEMBERS);
  if (!activity.ok) {
    return activity;
  }
  return ok({
    ...activity.value,
    seat: seat.value,
    ...appendedFieldsOf(result),
    process: process.value,
    processSource: processSource.value,
    screen: screen.value,
    screenSource: screenSource.value,
    episode: episode.value,
    episodeSource: episodeSource.value,
    declaration: declaration.value,
    declarationSource: declarationSource.value,
    lastAssistant: lastAssistant.value,
  });
}

/** The process section of `status`, from the seats service (§5). */
export interface StatusProcess {
  readonly pid: number | undefined;
  readonly hasExited: boolean;
  readonly exitCode: number | undefined;
  readonly signal: string | undefined;
}

export interface StatusScreen {
  readonly hash: string;
  /**
   * Present only when the terminal produced output this screen never received (a flood the holder dropped, or a
   * replay it cut): the frame may not show what the program drew until a whole replay rebuilds it.
   */
  readonly isIncomplete?: true;
}

export interface StatusEpisode {
  readonly label: string | undefined;
  readonly startedAt: number;
}

/**
 * The part of the stored declaration `status` shows (§5). The extra arguments and the harness session never
 * leave the daemon through it, because a seat may call `status` on itself.
 */
export interface StatusDeclaration {
  readonly provider: string;
  readonly workDir: string;
  readonly model: string | undefined;
  readonly effort: string;
}

/**
 * Where the declaration section came from: the stored row, no row at all, or a row the daemon holds but
 * cannot read, which it names rather than passing off as none.
 */
export const STATUS_DECLARATION_SOURCES = ["declaration", "none", "damaged"] as const;

/** One of the three, or `"unknown"` for a source a newer daemon added. */
export type StatusDeclarationSource = OrUnknown<(typeof STATUS_DECLARATION_SOURCES)[number]>;

/** Where the newest assistant text came from, tried in this order and degrading one step at a time. */
export const STATUS_ASSISTANT_SOURCES = ["transcript", "screen", "none"] as const;

/** One of the three, or `"unknown"` for a source a newer daemon added. */
export type StatusAssistantSource = OrUnknown<(typeof STATUS_ASSISTANT_SOURCES)[number]>;

export interface StatusAssistant {
  readonly text: string;
  readonly source: StatusAssistantSource;
}

/**
 * `status` answers what the daemon can see and names where each part came from. Activity evidence
 * describes owned processes, terminal output, profile hints and uncertainty. Every source is one this
 * build knows or `"unknown"`, which a newer daemon's source reads as.
 */
export interface StatusResult {
  readonly isolation?: IsolationSummary | undefined;
  readonly seat: string;
  readonly process: StatusProcess;
  readonly processSource: OrUnknown<"process">;
  /** Absent when the seat has no screen yet. */
  readonly screen: StatusScreen | undefined;
  readonly screenSource: OrUnknown<"screen" | "none">;
  /** Absent for an operational seat, which has no labeled episode. */
  readonly episode: StatusEpisode | undefined;
  readonly episodeSource: OrUnknown<"episode" | "none">;
  /** Absent for a seat spawned ad hoc, with no stored row, and for a stored row that cannot be read. */
  readonly declaration: StatusDeclaration | undefined;
  readonly declarationSource: StatusDeclarationSource;
  readonly lastAssistant: StatusAssistant;
  /** Absent when talking to a daemon predating activity status. */
  readonly activity?: StatusActivity;
  /** The seat's work label, behind `work-label`; undefined when it has none, or from a daemon that does not say. */
  readonly work?: string | undefined;
  /**
   * What the seat runs, where, who started it and since when (`seat-launch.ts`), after `work`; undefined from a
   * daemon that predates it and for a seat it has no launch for.
   */
  readonly launch?: SeatLaunchSection | undefined;
}

export function readStatusResult(result: JsonValue): ParseResult<StatusResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  return readStatusFields(shape.value);
}

export type { StatusActivity } from "./status-activity.ts";

export { STATUS_ACTIVITY_SOURCES, STATUS_ACTIVITY_STATES };
