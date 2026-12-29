import {
  type BuildIdentity,
  compareBuilds,
  describeBuild,
  describePeerBuild,
} from "@seatd/protocol/build-identity";
import type { DoctorCheck } from "../cli/doctor.policy.ts";
import type { HeardBuilds } from "../cli/doctor-build.policy.ts";
import { type Field, fieldLines, markLine } from "../style/blocks.policy.ts";
import { cellsOf, padToCells } from "../style/cells.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line, Piece } from "../style/rich-line.types.ts";

/** How far the next step sits in under its check. */
const STEP_INDENT = "    ";

/** The mark a check starts with: a check mark, a cross, a warning, or the dim mark of a check that could not run. */
function checkMark(check: DoctorCheck, look: Look): Line {
  if (check.status === "skipped") {
    return [toned("dim", glyphsOf(look).pending)];
  }
  if (check.status === "warn") {
    return [toned("warn", "!")];
  }
  return markLine({ look, isDone: check.status === "ok", text: [] }).slice(0, 1);
}

/** One check: its mark, its name, and what it found; under a cross or a warning, what to do next. */
function checkLines(check: DoctorCheck, input: { readonly look: Look; readonly nameCells: number }): Block {
  let detail: Piece = check.detail;
  if (check.status === "skipped") {
    detail = toned("dim", check.detail);
  }
  const line: Line = [
    ...checkMark(check, input.look),
    " ",
    toned("name", padToCells(check.name, input.nameCells)),
    "  ",
    detail,
  ];
  if (check.remediation === undefined) {
    return [line];
  }
  return [line, [STEP_INDENT, toned("accent", `${glyphsOf(input.look).arrow} ${check.remediation}`)]];
}

/** The verdict when nothing failed: every check passed, and how many of them warned. */
function passedVerdict(checks: readonly DoctorCheck[]): string {
  const warned = checks.filter((check) => check.status === "warn").length;
  if (warned === 0) {
    return `all ${checks.length} checks passed`;
  }
  return `all ${checks.length} checks passed, ${warned} with a warning`;
}

/** A note on a build, set apart from it so the two read apart without colour. */
function noteOf(look: Look, tone: "warn" | "dim", text: string): Piece[] {
  return [` ${glyphsOf(look).dot} `, toned(tone, text)];
}

/** How the daemon's build compares with this seatd's, said only when they are two builds. */
function daemonBuildNote(own: BuildIdentity, daemon: BuildIdentity | undefined, look: Look): Piece[] {
  if (daemon !== undefined && compareBuilds(own, daemon).kind !== "different") {
    return [];
  }
  return noteOf(look, "warn", "another build than this seatd");
}

/** How the holder's build compares with the daemon's: a holder keeps its build across daemon upgrades by design. */
function holderBuildNote(daemon: BuildIdentity, holder: BuildIdentity | null, look: Look): Piece[] {
  if (holder !== null && compareBuilds(daemon, holder).kind !== "different") {
    return [];
  }
  return noteOf(look, "dim", "kept across daemon upgrades by design");
}

/**
 * The daemon's and its holder's builds, each against the one it must match; no holder line where none is named, and
 * what went wrong where the daemon lists `builds` but could not be asked.
 */
function buildFields(own: BuildIdentity, builds: HeardBuilds, look: Look): Field[] {
  if (builds.kind === "unasked") {
    return [{ label: "daemon build", value: [toned("bad", "could not ask"), `: ${builds.reason}`] }];
  }
  if (builds.kind === "older") {
    return [
      {
        label: "daemon build",
        value: [describePeerBuild(undefined), ...daemonBuildNote(own, undefined, look)],
      },
    ];
  }
  const fields: Field[] = [
    {
      label: "daemon build",
      value: [describeBuild(builds.daemon), ...daemonBuildNote(own, builds.daemon, look)],
    },
  ];
  if (builds.holder !== undefined) {
    fields.push({
      label: "holder build",
      value: [describePeerBuild(builds.holder), ...holderBuildNote(builds.daemon, builds.holder, look)],
    });
  }
  return fields;
}

/** A daemon that answered: its protocol and capabilities from its hello, its build and its holder's from `builds`. */
export interface ReachableDaemon {
  readonly reachable: true;
  readonly protocolVersion: number;
  readonly capabilities: readonly string[];
  readonly builds: HeardBuilds;
}

/** `doctor`: each check on a line with its mark and what it found, and one verdict line last. */
export function doctorBlock(checks: readonly DoctorCheck[], look: Look): Block {
  const nameCells = Math.max(0, ...checks.map((check) => cellsOf(check.name)));
  const lines = checks.flatMap((check) => checkLines(check, { look, nameCells }));
  const failed = checks.filter((check) => check.status === "fail").length;
  if (failed === 0) {
    lines.push(markLine({ look, isDone: true, text: [toned("good", passedVerdict(checks))] }));
  } else {
    lines.push(
      markLine({ look, isDone: false, text: [toned("bad", `${failed} of ${checks.length} checks failed`)] }),
    );
  }
  return lines;
}

/**
 * `version`: this build, then the daemon's protocol and how many capabilities it offers, or why it did not answer, and
 * the daemon's and its holder's builds, each marked where it is not the build it should be.
 */
export function versionBlock(input: {
  readonly version: string;
  readonly build: BuildIdentity;
  readonly daemon: { readonly reachable: false; readonly reason: string } | ReachableDaemon;
  readonly look: Look;
}): Block {
  const { daemon } = input;
  const head: Line = [toned("name", "seatd"), " ", input.version];
  const build: Field = { label: "build", value: [describeBuild(input.build)] };
  if (!daemon.reachable) {
    return [
      head,
      ...fieldLines(
        [build, { label: "daemon", value: [toned("bad", "unreachable"), `: ${daemon.reason}`] }],
        "  ",
      ),
    ];
  }
  const { dot } = glyphsOf(input.look);
  const value: Piece[] = [
    toned("good", "reachable"),
    ` ${dot} protocol ${daemon.protocolVersion} ${dot} ${daemon.capabilities.length} capabilities`,
  ];
  return [
    head,
    ...fieldLines(
      [build, { label: "daemon", value }, ...buildFields(input.build, daemon.builds, input.look)],
      "  ",
    ),
  ];
}
