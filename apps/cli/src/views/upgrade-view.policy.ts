import type { JsonObject } from "@seatd/protocol/json-value.types";
import { fieldLines, markLine } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";

/*
 * What `seatd upgrade` says: whether a newer release exists, that nothing needed doing, or what it replaced, what it
 * kept, which services it restarted and which it left running, in the words a person reads and the object a dependent
 * parses. The doctor's checks that follow are doctor's own view.
 */

/** The holder's unit, which an upgrade never restarts: it holds every seat's terminal. */
const HOLDER_UNIT = "seatd-holder.service";

/** What `--check` found. */
interface UpgradeCheck {
  readonly current: string;
  readonly latest: string;
  readonly isNewer: boolean;
  readonly move?: PlatformMove | undefined;
}

/** The archives' platforms a change goes between, when this build is not of the machine's own: Intel to Apple silicon. */
interface PlatformMove {
  readonly from: string;
  readonly to: string;
}

/** One of the folder's names as the change found it: absent, a file, or a link and what it named. */
interface ReplacedName {
  readonly name: string;
  readonly was: "absent" | "file" | "link";
  readonly target?: string | undefined;
}

/** One unit's outcome: restarted, left alone and why, or a restart that failed or could not be asked for. */
interface UnitResult {
  readonly unit: string;
  readonly outcome: "restarted" | "notActive" | "failed" | "unreachable" | "elsewhere" | "notAsked";
  readonly reason?: string | undefined;
  /** The program a unit that runs another install starts. */
  readonly program?: string | undefined;
}

/** A change an earlier run left half done, which this run settled first: undone, or finished. */
interface RecoveredSwap {
  readonly kind: "undone" | "finished";
  readonly from: string;
  readonly to: string;
}

/** A build that was replaced: from which version to which, where, what was kept, and what was restarted. */
interface UpgradeDone {
  readonly kind: "upgraded" | "rolledBack";
  readonly from: string;
  readonly to: string;
  readonly folder: string;
  readonly previous: string;
  readonly replaced: readonly ReplacedName[];
  /** The executable's name, which every applet links to. */
  readonly executableName: string;
  /** Each daemon unit's outcome, or undefined where there is no systemd to ask. */
  readonly units: readonly UnitResult[] | undefined;
  readonly move?: PlatformMove | undefined;
  /** What the run's writes could not be made to do on this disk, said once. */
  readonly notice?: string | undefined;
}

/** What a person reads of a change an earlier run left half done. */
function recoveredText(recovered: RecoveredSwap): string {
  if (recovered.kind === "undone") {
    return `an earlier change from ${recovered.from} to ${recovered.to} was cut off; ${recovered.from} was put back whole`;
  }
  return `an earlier change from ${recovered.from} to ${recovered.to} was cut off; it was finished, and ${recovered.to} is in place with no service restarted onto it`;
}

function recoveredWire(recovered: RecoveredSwap | undefined): JsonObject | null {
  if (recovered === undefined) {
    return null;
  }
  return { action: recovered.kind, from: recovered.from, to: recovered.to };
}

/** The line about what the disk would not do, when it would not. */
function noticeBlock(notice: string | undefined, look: Look): Block {
  if (notice === undefined) {
    return [];
  }
  return [markLine({ look, isDone: true, text: [toned("dim", notice)] })];
}

/** The line about a settled earlier change, when there was one. */
function recoveredBlock(recovered: RecoveredSwap | undefined, look: Look): Block {
  if (recovered === undefined) {
    return [];
  }
  return [markLine({ look, isDone: true, text: [recoveredText(recovered)] })];
}

/** The platforms a change goes between, said only when they are two. */
function moveWire(move: PlatformMove | undefined): JsonObject {
  if (move === undefined) {
    return {};
  }
  return { platform: { from: move.from, to: move.to } };
}

function checkWire(check: UpgradeCheck): JsonObject {
  return { current: check.current, latest: check.latest, newer: check.isNewer, ...moveWire(check.move) };
}

function checkBlock(check: UpgradeCheck, look: Look): Block {
  if (check.isNewer) {
    return [
      markLine({
        look,
        isDone: true,
        text: [
          `seatd ${check.latest} is published; this is ${check.current}. `,
          toned("accent", "seatd upgrade"),
          " installs it",
        ],
      }),
    ];
  }
  const upToDate = `seatd ${check.current} is up to date (latest ${check.latest})`;
  if (check.move === undefined) {
    return [markLine({ look, isDone: true, text: [upToDate] })];
  }
  const other = `${upToDate}, but it is the ${check.move.from} build on a ${check.move.to} machine`;
  if (check.current !== check.latest) {
    return [markLine({ look, isDone: true, text: [other] })];
  }
  return [
    markLine({
      look,
      isDone: true,
      text: [`${other}. `, toned("accent", "seatd upgrade"), ` installs the ${check.move.to} one`],
    }),
  ];
}

/** Nothing to do: the build is the one asked for, or newer than the latest, and why. */
function unchangedBlock(input: { readonly reason: string; readonly look: Look }): Block {
  return [markLine({ look: input.look, isDone: true, text: [input.reason, "; nothing was changed"] })];
}

/** The names that were regular files, which the change replaced with links, so a person knows their copies went. */
function convertedNames(done: UpgradeDone): readonly string[] {
  return done.replaced
    .filter(
      (entry) => entry.was === "file" && entry.name !== done.executableName && !entry.name.startsWith("lib"),
    )
    .map((entry) => entry.name);
}

/** That the names were copies and are now links, said for one name or several. */
function convertedText(names: readonly string[], executableName: string): string {
  if (names.length === 1) {
    return `${names[0]} was a copy of a build and is now a link to ${executableName}; the copy is kept`;
  }
  return `${names.join(", ")} were copies of a build and are now links to ${executableName}; the copies are kept`;
}

function unitLine(unit: UnitResult): Line {
  switch (unit.outcome) {
    case "restarted":
      return [toned("good", "restarted")];
    case "notActive":
      return [toned("dim", "not running, left alone; it runs the new build from its next start")];
    case "elsewhere":
      return [
        toned("bad", "not restarted"),
        `: it runs ${unit.program ?? "another program"}, not this folder's build`,
      ];
    case "unreachable":
      return [toned("bad", "not restarted"), `: the user's systemd could not be asked: ${unit.reason ?? ""}`];
    case "notAsked":
      return [toned("dim", "not restarted"), `: ${unit.reason ?? ""}`];
    default:
      return [toned("bad", "restart failed"), `: ${unit.reason ?? ""}`];
  }
}

function doneBlock(done: UpgradeDone, look: Look): Block {
  const { arrow } = glyphsOf(look);
  let verb = "upgraded";
  if (done.kind === "rolledBack") {
    verb = "rolled back";
  }
  let { from, to } = done;
  if (done.move !== undefined) {
    from = `${from} (${done.move.from})`;
    to = `${to} (${done.move.to})`;
  }
  const lines: Line[] = [
    markLine({
      look,
      isDone: true,
      text: [`${verb} seatd ${from} ${arrow} ${to} in `, toned("accent", done.folder)],
    }),
  ];
  const fields = [
    {
      label: "kept",
      value: [`${done.from} in `, toned("accent", done.previous), "; seatd upgrade --rollback puts it back"],
    },
  ];
  const converted = convertedNames(done);
  if (converted.length > 0) {
    fields.push({ label: "links", value: [convertedText(converted, done.executableName)] });
  }
  if (done.units === undefined) {
    fields.push({
      label: "daemon",
      value: ["no systemd user manager here: the daemon runs the new build from its next start"],
    });
  } else {
    for (const unit of done.units) {
      fields.push({ label: unit.unit, value: [...unitLine(unit)] });
    }
    fields.push({
      label: HOLDER_UNIT,
      value: [
        toned("dim", "not restarted: it keeps the build it started with, as restarting it ends every seat"),
      ],
    });
  }
  if (done.notice !== undefined) {
    fields.push({ label: "disk", value: [toned("dim", done.notice)] });
  }
  return [...lines, ...fieldLines(fields, "  ")];
}

function doneWire(done: UpgradeDone): JsonObject {
  let units: JsonObject[] | null = null;
  if (done.units !== undefined) {
    units = done.units.map((unit) => ({
      unit: unit.unit,
      outcome: unit.outcome,
      reason: unit.reason ?? null,
      program: unit.program ?? null,
    }));
  }
  return {
    changed: true,
    action: done.kind,
    from: done.from,
    to: done.to,
    ...moveWire(done.move),
    folder: done.folder,
    previous: done.previous,
    replaced: done.replaced.map((entry) => ({
      name: entry.name,
      was: entry.was,
      target: entry.target ?? null,
    })),
    units,
    holder: "not restarted",
    notice: done.notice ?? null,
  };
}

export type { PlatformMove, RecoveredSwap, ReplacedName, UnitResult, UpgradeCheck, UpgradeDone };
export {
  checkBlock,
  checkWire,
  doneBlock,
  doneWire,
  noticeBlock,
  recoveredBlock,
  recoveredWire,
  unchangedBlock,
};
