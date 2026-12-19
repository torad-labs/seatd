import { type GridSize, parseGridSize } from "#kernel/grid-size.ts";
import { formatPrincipal, parsePrincipal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { type CapAmounts, parseSeatLimits } from "#kernel/seat-caps.ts";
import { parseSeatKind, parseSeatTags, type SeatKind } from "#kernel/seat-classification.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { parseWorkLabel, type WorkLabel } from "#kernel/work-label.ts";
import {
  isBoolean,
  isByteCount,
  isFields,
  isString,
  type LaunchFields,
  optionalOf,
  optionalPath,
  stringMapOf,
  stringsOf,
} from "./launch-tag-fields.policy.ts";
import type { HeldTag, SpawnRequest } from "./seat.types.ts";

/*
 * The launch a seat's tag carries, so that the daemon that takes the seat over keeps what its caller asked
 * for (20-terminal-holder.md section 6.2): the program a respawn starts again, whether the exit stays
 * readable, the diagnostic file and its budget, the grid, the group and caps it ran under, its work label, and
 * the harness session it resumes, which no verb answers. It sits under the tag's `launch` field, which an earlier
 * release of this tag ignores, so the tag keeps its version. Its fields are read by `launch-tag-fields.policy.ts`.
 */

/** One optional field as the tag writes it: present only when the launch had it. */
type Written = readonly [string, HeldTag] | undefined;

function sizeOf(fields: LaunchFields): Result<GridSize | undefined, string> {
  const { cols, rows } = fields;
  if (cols === undefined && rows === undefined) {
    return ok(undefined);
  }
  const size = parseGridSize({ cols, rows });
  if (!size.ok) {
    return err(`its launch grid is not a grid: ${size.error.kind}`);
  }
  return ok(size.value);
}

function unsetEnvOf(fields: LaunchFields): Result<readonly string[] | undefined, string> {
  if (fields.unsetEnv === undefined) {
    return ok(undefined);
  }
  return stringsOf(fields.unsetEnv, "unsetEnv");
}

function written(name: string, value: HeldTag | undefined): Written {
  if (value === undefined) {
    return undefined;
  }
  return [name, value];
}

function sizeFields(size: GridSize | undefined): readonly Written[] {
  if (size === undefined) {
    return [];
  }
  return [
    ["cols", size.cols],
    ["rows", size.rows],
  ];
}

type LaunchProgram = Pick<
  SeatLaunch,
  "requester" | "provider" | "extraArgs" | "env" | "workDir" | "model" | "unsetEnv"
>;
type LaunchKeeping = Pick<SeatLaunch, "shouldRemainOnExit" | "outputLog" | "outputLogMaxBytes" | "size">;
type LaunchPlacement = Pick<SeatLaunch, "group" | "limits" | "work" | "session">;

type LaunchClassification = Pick<SeatLaunch, "kind" | "isEphemeral" | "tags">;

function classificationFieldOf(fields: LaunchFields): Result<LaunchClassification, string> {
  const result: { kind?: SeatKind; isEphemeral?: boolean; tags?: Readonly<Record<string, string>> } = {};
  if (fields.kind !== undefined) {
    const kind = parseSeatKind(fields.kind);
    if (!kind.ok) {
      return err(`its launch ${kind.error}`);
    }
    result.kind = kind.value;
  }
  const ephemeral = optionalOf(fields, { name: "ephemeral", isKind: isBoolean });
  if (!ephemeral.ok) {
    return ephemeral;
  }
  if (ephemeral.value !== undefined) {
    result.isEphemeral = ephemeral.value;
  }
  if (fields.tags !== undefined) {
    const tags = parseSeatTags(fields.tags);
    if (!tags.ok) {
      return err(`its launch ${tags.error}`);
    }
    result.tags = tags.value;
  }
  return ok(result);
}
/** The work label the launch carried, so the daemon that takes the seat over shows the work it is part of. */
function workOf(fields: LaunchFields): Result<WorkLabel | undefined, string> {
  const raw = optionalOf(fields, { name: "work", isKind: isString });
  if (!raw.ok) {
    return raw;
  }
  if (raw.value === undefined) {
    return ok(undefined);
  }
  const work = parseWorkLabel(raw.value);
  if (!work.ok) {
    return err(`its launch work is not a work label: ${work.error}`);
  }
  return ok(work.value);
}

/**
 * Where the seat ran, the caps it asked for and the work it is part of, so a respawn puts it back in its group under
 * its own caps, with its label.
 */
function placementOf(fields: LaunchFields): Result<LaunchPlacement, string> {
  let group: SeatGroup | undefined;
  if (fields.group !== undefined) {
    if (typeof fields.group !== "string") {
      return err("its launch group is not a string");
    }
    const parsed = parseSeatGroup(fields.group);
    if (!parsed.ok) {
      return err(`its launch group is not a group: ${parsed.error}`);
    }
    group = parsed.value;
  }
  let limits: CapAmounts | undefined;
  if (fields.limits !== undefined) {
    const parsed = parseSeatLimits(fields.limits, "limits");
    if (!parsed.ok) {
      return err(`its launch limits are not caps: ${parsed.error}`);
    }
    limits = parsed.value;
  }
  const work = workOf(fields);
  if (!work.ok) {
    return work;
  }
  const session = optionalOf(fields, { name: "session", isKind: isString });
  if (!session.ok) {
    return session;
  }
  return ok({ group, limits, work: work.value, session: session.value });
}

/** What the launch runs, and as whom. */
function programOf(fields: LaunchFields): Result<LaunchProgram, string> {
  const { requester: rawRequester, provider } = fields;
  if (typeof rawRequester !== "string" || typeof provider !== "string") {
    return err("its launch names no requester or provider");
  }
  const requester = parsePrincipal(rawRequester);
  if (!requester.ok) {
    return err("its launch requester is not a principal");
  }
  const extraArgs = stringsOf(fields.extraArgs, "extraArgs");
  if (!extraArgs.ok) {
    return extraArgs;
  }
  const env = stringMapOf(fields.env);
  if (!env.ok) {
    return env;
  }
  const workDir = optionalPath(fields, "workDir");
  if (!workDir.ok) {
    return workDir;
  }
  const model = optionalOf(fields, { name: "model", isKind: isString });
  if (!model.ok) {
    return model;
  }
  const unsetEnv = unsetEnvOf(fields);
  if (!unsetEnv.ok) {
    return unsetEnv;
  }
  return ok({
    requester: requester.value,
    provider,
    extraArgs: extraArgs.value,
    env: env.value,
    workDir: workDir.value,
    model: model.value,
    unsetEnv: unsetEnv.value,
  });
}

/** What the daemon keeps for the seat beyond its program: the exit, the diagnostic file and the grid. */
function keepingOf(fields: LaunchFields): Result<LaunchKeeping, string> {
  const remainOnExit = optionalOf(fields, { name: "remainOnExit", isKind: isBoolean });
  if (!remainOnExit.ok) {
    return remainOnExit;
  }
  const outputLog = optionalPath(fields, "outputLog");
  if (!outputLog.ok) {
    return outputLog;
  }
  const maxBytes = optionalOf(fields, { name: "outputLogMaxBytes", isKind: isByteCount });
  if (!maxBytes.ok) {
    return maxBytes;
  }
  const size = sizeOf(fields);
  if (!size.ok) {
    return size;
  }
  return ok({
    shouldRemainOnExit: remainOnExit.value,
    outputLog: outputLog.value,
    outputLogMaxBytes: maxBytes.value,
    size: size.value,
  });
}

/** What of a spawn its tag keeps: the request without the seat, the episode's labels or a restoration's attempt. */
export type SeatLaunch = Omit<SpawnRequest, "seat" | "labels" | "episodeLabel" | "recoveryAttempt">;

export function launchOf(request: SpawnRequest): SeatLaunch {
  const {
    seat: _seat,
    labels: _labels,
    episodeLabel: _episodeLabel,
    recoveryAttempt: _attempt,
    ...launch
  } = request;
  return launch;
}

export function writeSeatLaunch(launch: SeatLaunch): HeldTag {
  const fields: Written[] = [
    ["requester", formatPrincipal(launch.requester)],
    ["provider", launch.provider],
    ["extraArgs", [...launch.extraArgs]],
    ["env", { ...launch.env }],
    written("workDir", launch.workDir),
    written("model", launch.model),
    written("unsetEnv", launch.unsetEnv && [...launch.unsetEnv]),
    written("remainOnExit", launch.shouldRemainOnExit),
    written("outputLog", launch.outputLog),
    written("outputLogMaxBytes", launch.outputLogMaxBytes),
    ...sizeFields(launch.size),
    written("group", launch.group),
    written("limits", launch.limits && { ...launch.limits }),
    written("work", launch.work),
    written("session", launch.session),
    written("kind", launch.kind),
    written("ephemeral", launch.isEphemeral),
    written("tags", launch.tags && { ...launch.tags }),
  ];
  return Object.fromEntries(fields.filter((field) => field !== undefined));
}

/** Reads the launch a tag carries, or says why it cannot. */
export function readSeatLaunch(value: HeldTag | undefined): Result<SeatLaunch, string> {
  if (!isFields(value)) {
    return err("its launch is not an object");
  }
  const program = programOf(value);
  if (!program.ok) {
    return program;
  }
  const keeping = keepingOf(value);
  if (!keeping.ok) {
    return keeping;
  }
  const placement = placementOf(value);
  if (!placement.ok) {
    return placement;
  }
  const classification = classificationFieldOf(value);
  if (!classification.ok) {
    return classification;
  }
  return ok({ ...program.value, ...keeping.value, ...placement.value, ...classification.value });
}
