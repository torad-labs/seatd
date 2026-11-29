import type { SeatLaunchSection } from "@seatd/protocol/seat-launch";
import type { Field } from "../style/blocks.policy.ts";
import { toned } from "../style/paint.policy.ts";
import { clockText, spanText } from "./age-text.policy.ts";

/*
 * What a seat runs, where, who started it and since when, as a person reads it (`seat-launch.ts`). `status`,
 * `inspect` and attach say it the same way, so a seat whose program draws nothing, such as a headless
 * `claude --print`, is still told apart from the next one.
 */

/** An argument a shell would read back as itself without quotes. */
const PLAIN_ARGUMENT = /^[A-Za-z0-9_\-.,:/=@%+^]+$/u;
/** Below it, and DEL, a character is a control, which `$'…'` spells as an escape so the argv stays on one line. */
const FIRST_PRINTABLE = 0x20;
const DELETE = 0x7f;
const HEX = 16;
const HEX_DIGITS = 2;
const PRINCIPAL_SEAT_PREFIX = "seat:";
const PRINCIPAL_ATTACH_PREFIX = "attach:";

const CONTROL_ESCAPES: Readonly<Record<string, string>> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };

function isControl(character: string): boolean {
  const code = character.charCodeAt(0);
  return code < FIRST_PRINTABLE || code === DELETE;
}

/** One character inside `$'…'`: a control as its escape, a backslash or quote escaped, anything else itself. */
function ansiQuoted(character: string): string {
  if (character === "\\" || character === "'") {
    return `\\${character}`;
  }
  if (!isControl(character)) {
    return character;
  }
  return (
    CONTROL_ESCAPES[character] ?? `\\x${character.charCodeAt(0).toString(HEX).padStart(HEX_DIGITS, "0")}`
  );
}

/** One argument as a shell would take it back: bare, single-quoted, or `$'…'` when it holds a control. */
function quotedArgument(argument: string): string {
  if (PLAIN_ARGUMENT.test(argument)) {
    return argument;
  }
  const characters = [...argument];
  if (characters.some(isControl)) {
    return `$'${characters.map(ansiQuoted).join("")}'`;
  }
  return `'${argument.replaceAll("'", "'\\''")}'`;
}

/** The argv on one line, each argument quoted as a shell would need it, and a mark when the daemon cut it. */
export function argvText(launch: Pick<SeatLaunchSection, "argv" | "isArgvCut">): string {
  if (launch.argv === undefined || launch.argv.length === 0) {
    return "not started yet";
  }
  const text = launch.argv.map(quotedArgument).join(" ");
  if (launch.isArgvCut) {
    return `${text} [cut]`;
  }
  return text;
}

/** Who asked for the launch: the host, a role, or the seat whose token asked. */
export function requesterText(requester: string | undefined): string {
  if (requester === undefined) {
    return "unknown";
  }
  if (requester === "host") {
    return "host";
  }
  if (requester.startsWith(PRINCIPAL_SEAT_PREFIX)) {
    return `seat ${requester.slice(PRINCIPAL_SEAT_PREFIX.length)}`;
  }
  if (requester.startsWith(PRINCIPAL_ATTACH_PREFIX)) {
    return requester;
  }
  return `role ${requester}`;
}

/** When the process started, and how long ago when the caller knows the time now. */
export function startedText(startedAt: number | undefined, now: number | undefined): string {
  if (startedAt === undefined) {
    return "not started yet";
  }
  const at = clockText(startedAt);
  if (now === undefined) {
    return at;
  }
  return `${spanText({ at: startedAt, now })} ago, at ${at}`;
}

/** The launch as aligned rows: what runs, where, who started it, and since when. */
export function launchFields(launch: SeatLaunchSection, now: number | undefined): Field[] {
  return [
    { label: "runs", value: [argvText(launch)] },
    { label: "in", value: [launch.workDir] },
    { label: "started by", value: [requesterText(launch.requester)] },
    { label: "started", value: [toned("dim", startedText(launch.startedAt, now))] },
  ];
}

/**
 * The launch in one line, for attach's header: `runs <argv> in <folder> · started by <who> <age> ago`.
 */
export function launchLine(seat: string, input: { launch: SeatLaunchSection; now: number }): string {
  const { launch, now } = input;
  return `${seat} runs ${argvText(launch)} in ${launch.workDir} · started by ${requesterText(launch.requester)} ${startedText(launch.startedAt, now)}`;
}
