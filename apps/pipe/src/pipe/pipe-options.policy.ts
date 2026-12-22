import {
  MAX_SEAT_TAGS,
  MAX_SEAT_TAGS_BYTES,
  parseSeatKind,
  parseSeatTagEntry,
  type SeatKind,
  seatTagsByteLength,
} from "@seatd/protocol/seat-classification";

/**
 * The launcher's options end at the command or `--`; the command's arguments pass through verbatim.
 */

const PIPE_USAGE =
  "usage: seatd-pipe [--name NAME] [--program WORD] [--group GROUP] [--kind interactive|worker] [--ephemeral] [--tag KEY=VALUE]... [--root PATH] [--record DIR] [--events NEW_DIR | --stream-v2 NEW_DIR | --managed-v2 NEW_DIR [--record-program]] [--adapter NAME | --pipe-profile FILE] [--translator NAME] [--harness-map FILE] [--extra-settings PATH]... [--agy-reads=session|off] [--] COMMAND [ARGUMENT ...] | seatd-pipe --terminal [--root PATH] [--group GROUP] -- COMMAND [ARGUMENT ...] | seatd-pipe --subscribe DIR | seatd-pipe --read-v2 DIR [--after SEQ | --range FROM:TO | --snapshot [SEQ]] [--translator NAME] | seatd-pipe --sources-v2 | seatd-pipe --recover-v2 DIR | seatd-pipe adapter test PROFILE RECORDING | seatd-pipe adapter build ADAPTER.ts OUT.js | seatd-pipe translator test PROFILE RECORDING | seatd-pipe --version|-V | seatd-pipe --check [HARNESS|AGENT] [--json] [--keep DIR] [--root DIR] | seatd-pipe --check --status [--json] [--root DIR] | seatd-pipe --check --answer KEPT_RUN [--json] [--root DIR]";

interface LauncherOptions {
  name: string | undefined;
  program: string | undefined;
  group: string | undefined;
  root: string | undefined;
  record: string | undefined;
  events?: string;
  streamV2?: string;
  managedV2?: string;
  /** Whether a managed launch writes down which process its program is, and how that ended (`program.json`). */
  isProgramRecorded?: boolean;
  adapter?: string;
  translator?: string;
  pipeProfile?: string;
  harnessMap: string | undefined;
  extraSettings: string[];
  agyReads: "session" | "off" | undefined;
  kind?: SeatKind;
  isEphemeral?: boolean;
  tags?: Map<string, string>;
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
]);

const DEFAULT_OPTIONS = {
  name: undefined,
  program: undefined,
  group: undefined,
  root: undefined,
  record: undefined,
  harnessMap: undefined,
  agyReads: undefined,
};

const TERMINAL_OPTIONS = new Map<string, "help" | "version">([
  ["--help", "help"],
  ["-h", "help"],
  ["--version", "version"],
  ["-V", "version"],
]);

const OPTION_AND_VALUE = 2;

function takeTagOption(taken: LauncherOptions, value: string | undefined): "usage" | typeof OPTION_AND_VALUE {
  if (value === undefined || value.length === 0) {
    return "usage";
  }
  const entry = parseSeatTagEntry(value);
  if (!entry.ok) {
    return "usage";
  }
  const tags = taken.tags ?? new Map<string, string>();
  tags.set(entry.value[0], entry.value[1]);
  if (tags.size > MAX_SEAT_TAGS) {
    return "usage";
  }
  taken.tags = tags;
  return OPTION_AND_VALUE;
}

function takeClassificationOption(
  taken: LauncherOptions,
  { word, value }: { readonly word: string; readonly value: string | undefined },
): "usage" | 1 | typeof OPTION_AND_VALUE | undefined {
  if (word === "--ephemeral") {
    taken.isEphemeral = true;
    return 1;
  }
  if (word === "--record-program") {
    taken.isProgramRecorded = true;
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
    return takeTagOption(taken, value);
  }
  return undefined;
}

function isDuplicateSingleton(
  key:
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
    | undefined,
  taken: LauncherOptions,
): boolean {
  if (key === "events" || key === "streamV2" || key === "managedV2") {
    return taken.events !== undefined || taken.streamV2 !== undefined || taken.managedV2 !== undefined;
  }
  return false;
}

function takeOption(
  taken: LauncherOptions,
  { word, value }: { readonly word: string; readonly value: string | undefined },
): "command" | "usage" | 1 | typeof OPTION_AND_VALUE {
  const classification = takeClassificationOption(taken, { word, value });
  if (classification !== undefined) {
    return classification;
  }
  const isJoinedAgyReads = word.startsWith("--agy-reads=");
  if (word === "--agy-reads" || isJoinedAgyReads) {
    let mode = value;
    let words: 1 | typeof OPTION_AND_VALUE = OPTION_AND_VALUE;
    if (isJoinedAgyReads) {
      mode = word.slice("--agy-reads=".length);
      words = 1;
    }
    if (mode !== "session" && mode !== "off") {
      return "usage";
    }
    taken.agyReads = mode;
    return words;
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

function finalTagsOf(
  tags: Map<string, string> | undefined,
): { readonly ok: true; readonly tags?: Readonly<Record<string, string>> } | { readonly ok: false } {
  if (tags === undefined) {
    return { ok: true };
  }
  const normalized = Object.fromEntries(tags);
  if (seatTagsByteLength(normalized) > MAX_SEAT_TAGS_BYTES) {
    return { ok: false };
  }
  return { ok: true, tags: normalized };
}

function validCombination(taken: LauncherOptions, first: string | undefined): boolean {
  const hasDriver =
    taken.adapter !== undefined || taken.pipeProfile !== undefined || taken.translator !== undefined;
  if (taken.managedV2 !== undefined) {
    return first === "--managed-v2" && taken.name !== undefined && taken.root !== undefined && !hasDriver;
  }
  return (
    taken.isProgramRecorded !== true &&
    !(taken.pipeProfile !== undefined && taken.adapter !== undefined) &&
    (taken.events === undefined || !hasDriver)
  );
}

function pipeOptionsOf(argv: readonly string[]): PipeOptions | "help" | "usage" | "version" {
  const taken: LauncherOptions = { ...DEFAULT_OPTIONS, extraSettings: [] };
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
  const { tags, ...rest } = taken;
  const finalTags = finalTagsOf(tags);
  if (!finalTags.ok) {
    return "usage";
  }
  return {
    ...rest,
    ...(finalTags.tags !== undefined && { tags: finalTags.tags }),
    command,
    args: argv.slice(index + 1),
  };
}

export type { PipeOptions };
export { PIPE_USAGE, pipeOptionsOf };
