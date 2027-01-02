import { parseSeatKind, parseSeatTagEntries, type SeatKind } from "@seatd/protocol/seat-classification";
import {
  hasSeatlessOption,
  SEATLESS_MODE_FLAG,
  type SeatlessOptions,
  validSeatless,
} from "./pipe-seatless-options.policy.ts";
import { takeWindowOption, type WindowOptions } from "./pipe-window-options.policy.ts";

/**
 * The launcher's options end at the command or `--`; the command's arguments pass through verbatim.
 */

const PIPE_USAGE =
  "usage: seatd-pipe [--name NAME] [--program WORD] [--group GROUP] [--kind interactive|worker] [--ephemeral] [--tag KEY=VALUE]... [--root PATH] [--tty [--tty-size COLSxROWS] | --window [--accessibility] [--fps N]] [--record DIR] [--events NEW_DIR | --stream-v2 NEW_DIR | --managed-v2 NEW_DIR [--record-program] [--scoped]] [--adapter NAME | --pipe-profile FILE] [--translator NAME] [--harness-map FILE] [--extra-settings PATH]... [--] COMMAND [ARGUMENT ...] | seatd-pipe --no-seat [--journals DIR] [--cwd DIR] [--journal-bytes N] [--no-input] [--channel] [--end-with PID | --group-stops] [--tty [--tty-size COLSxROWS] | --window [--accessibility] [--fps N]] [--] COMMAND [ARGUMENT ...] | seatd-pipe --terminal [--root PATH] [--group GROUP] -- COMMAND [ARGUMENT ...] | seatd-pipe --exec [--set NAME=VALUE]... -- COMMAND [ARGUMENT ...] | seatd-pipe --subscribe DIR | seatd-pipe --read-v2 DIR [--after SEQ | --range FROM:TO | --snapshot [SEQ]] [--translator NAME] | seatd-pipe --sources-v2 | seatd-pipe --recover-v2 DIR | seatd-pipe adapter test PROFILE RECORDING | seatd-pipe adapter build ADAPTER.ts OUT.js | seatd-pipe translator test PROFILE RECORDING | seatd-pipe --version|-V | seatd-pipe --check --status [--json] [--root DIR]";

/** The terminal a launch has the launcher hold for its program, in character cells. */
interface PipeTerminal {
  readonly cols: number;
  readonly rows: number;
}

/** What a terminal is when nobody says: the size programs take one to have. */
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_TERMINAL: PipeTerminal = { cols: DEFAULT_COLS, rows: DEFAULT_ROWS };
/** Up to 999 cells each way, which no screen reaches and every terminal can be made. */
const TERMINAL_SIZE = /^(?<cols>[1-9]\d{0,2})x(?<rows>[1-9]\d{0,2})$/u;

interface LauncherOptions extends SeatlessOptions, WindowOptions {
  name: string | undefined;
  program: string | undefined;
  group: string | undefined;
  root: string | undefined;
  record: string | undefined;
  events?: string;
  streamV2?: string;
  managedV2?: string;
  isScoped?: boolean;
  /** Whether a managed launch writes down which process its program is, and how that ended (`program.json`). */
  isProgramRecorded?: boolean;
  adapter?: string;
  translator?: string;
  pipeProfile?: string;
  harnessMap: string | undefined;
  extraSettings: string[];
  kind?: SeatKind;
  isEphemeral?: boolean;
  /** Set when the program is to run on a terminal the launcher holds, and not on the launcher's pipes. */
  terminal?: PipeTerminal;
  /** Each `--tag` as it was written. */
  readonly tags: string[];
}

interface PipeOptions extends Omit<Readonly<LauncherOptions>, "extraSettings" | "tags"> {
  readonly extraSettings: readonly string[];
  readonly tags?: Readonly<Record<string, string>>;
  readonly source?: string;
  readonly command: string;
  readonly args: readonly string[];
}

const VALUE_OPTIONS = new Map<
  string,
  | "name"
  | "program"
  | "group"
  | "root"
  | "record"
  | "events"
  | "streamV2"
  | "managedV2"
  | "adapter"
  | "translator"
  | "pipeProfile"
  | "harnessMap"
  | "programCwd"
  | "journals"
  | "journalBytes"
  | "endWith"
>([
  ["--name", "name"],
  ["--program", "program"],
  ["--group", "group"],
  ["--root", "root"],
  ["--record", "record"],
  ["--events", "events"],
  ["--stream-v2", "streamV2"],
  ["--managed-v2", "managedV2"],
  ["--adapter", "adapter"],
  ["--translator", "translator"],
  ["--pipe-profile", "pipeProfile"],
  ["--harness-map", "harnessMap"],
  ["--cwd", "programCwd"],
  ["--journals", "journals"],
  ["--journal-bytes", "journalBytes"],
  ["--end-with", "endWith"],
]);

const FLAG_OPTIONS = new Map<
  string,
  | "isEphemeral"
  | "isScoped"
  | "isProgramRecorded"
  | "isSeatless"
  | "hasNoInput"
  | "hasChannel"
  | "isStoppedAsGroup"
>([
  ["--ephemeral", "isEphemeral"],
  ["--scoped", "isScoped"],
  ["--record-program", "isProgramRecorded"],
  [SEATLESS_MODE_FLAG, "isSeatless"],
  ["--no-input", "hasNoInput"],
  ["--channel", "hasChannel"],
  ["--group-stops", "isStoppedAsGroup"],
]);

const DEFAULT_OPTIONS = {
  name: undefined,
  program: undefined,
  group: undefined,
  root: undefined,
  record: undefined,
  harnessMap: undefined,
};

const TERMINAL_OPTIONS = new Map<string, "help" | "version">([
  ["--help", "help"],
  ["-h", "help"],
  ["--version", "version"],
  ["-V", "version"],
]);

const OPTION_AND_VALUE = 2;

function takeClassificationOption(
  taken: LauncherOptions,
  { word, value }: { readonly word: string; readonly value: string | undefined },
): "usage" | 1 | typeof OPTION_AND_VALUE | undefined {
  const flag = FLAG_OPTIONS.get(word);
  if (flag !== undefined) {
    taken[flag] = true;
    return 1;
  }
  if (word === "--kind") {
    const kind = parseSeatKind(value);
    if (value === undefined || value.length === 0 || !kind.ok || kind.value === undefined) {
      return "usage";
    }
    taken.kind = kind.value;
    return OPTION_AND_VALUE;
  }
  if (word === "--tag") {
    if (value === undefined) {
      return "usage";
    }
    taken.tags.push(value);
    return OPTION_AND_VALUE;
  }
  return undefined;
}

/** `--tty` asks for a terminal of the usual size, and `--tty-size` for one of the size it names. */
function takeTtyOption(
  taken: LauncherOptions,
  { word, value }: { readonly word: string; readonly value: string | undefined },
): "usage" | 1 | typeof OPTION_AND_VALUE | undefined {
  if (word === "--tty") {
    taken.terminal ??= DEFAULT_TERMINAL;
    return 1;
  }
  if (word !== "--tty-size") {
    return undefined;
  }
  const { cols, rows } = TERMINAL_SIZE.exec(value ?? "")?.groups ?? {};
  if (cols === undefined || rows === undefined) {
    return "usage";
  }
  taken.terminal = { cols: Number(cols), rows: Number(rows) };
  return OPTION_AND_VALUE;
}

function isDuplicateSingleton(key: string | undefined, taken: LauncherOptions): boolean {
  if (key === "events" || key === "streamV2" || key === "managedV2") {
    return taken.events !== undefined || taken.streamV2 !== undefined || taken.managedV2 !== undefined;
  }
  return false;
}

function takeOption(
  taken: LauncherOptions,
  { word, value }: { readonly word: string; readonly value: string | undefined },
): "command" | "usage" | 1 | typeof OPTION_AND_VALUE {
  const own =
    takeClassificationOption(taken, { word, value }) ??
    takeTtyOption(taken, { word, value }) ??
    takeWindowOption(taken, { word, value });
  if (own !== undefined) {
    return own;
  }
  const key = VALUE_OPTIONS.get(word);
  if (key === undefined && word !== "--extra-settings") {
    return "command";
  }
  if (value === undefined || value.length === 0 || isDuplicateSingleton(key, taken)) {
    return "usage";
  }
  if (key === undefined) {
    taken.extraSettings.push(value);
  } else {
    taken[key] = value;
  }
  return OPTION_AND_VALUE;
}

function validCombination(taken: LauncherOptions, first: string | undefined): boolean {
  if (taken.window !== undefined && taken.terminal !== undefined) {
    return false;
  }
  if (hasSeatlessOption(taken)) {
    return validSeatless(taken, first);
  }
  const hasDriver =
    taken.adapter !== undefined || taken.pipeProfile !== undefined || taken.translator !== undefined;
  if (taken.managedV2 !== undefined) {
    return first === "--managed-v2" && taken.name !== undefined && taken.root !== undefined && !hasDriver;
  }
  return (
    taken.isProgramRecorded !== true &&
    taken.isScoped !== true &&
    !(taken.pipeProfile !== undefined && taken.adapter !== undefined) &&
    (taken.events === undefined || !hasDriver)
  );
}

function pipeOptionsOf(argv: readonly string[]): PipeOptions | "help" | "usage" | "version" {
  const taken: LauncherOptions = { ...DEFAULT_OPTIONS, extraSettings: [], tags: [] };
  let index = 0;
  while (index < argv.length) {
    const word = argv[index] ?? "";
    if (word === "--") {
      index += 1;
      break;
    }
    const terminal = TERMINAL_OPTIONS.get(word);
    if (terminal !== undefined) {
      return terminal;
    }
    const step = takeOption(taken, { word, value: argv[index + 1] });
    if (step === "command") {
      break;
    }
    if (step === "usage") {
      return step;
    }
    index += step;
  }
  const command = argv[index];
  if (command === undefined || command.length === 0) {
    return "usage";
  }
  if (!validCombination(taken, argv[0])) {
    return "usage";
  }
  const { tags: entries, ...rest } = taken;
  const tags = parseSeatTagEntries(entries);
  if (!tags.ok) {
    return "usage";
  }
  return {
    ...rest,
    ...(entries.length > 0 && { tags: tags.value }),
    command,
    args: argv.slice(index + 1),
  };
}

export type { PipeOptions, PipeTerminal };
export { PIPE_USAGE, pipeOptionsOf };
