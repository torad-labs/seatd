const DURATION_PATTERN = /^(?<amount>[1-9]\d*)(?<unit>ms|s|m|h|d)?$/u;
const DURATION_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
const BLOCKING_CLI_ACTIONS = new Set([
  "run",
  "batch",
  "reconcile",
  "recover",
  "take",
  "cancel",
  "cancelChild",
  "trigger",
]);

const USAGE =
  "seatd build FILE [--objective FILE] [-o PLAN] [--modules FILE] [--map PATH] | check PROGRAM [--objective FILE] | test PROGRAM FIXTURE | replay PLAN TRACE | run PROGRAM [SUBJECT] [--input JSON|@FILE] [--objective FILE] [--id ID] [--root DIR] [--signals FILE] [--take] [--timeout DURATION] | batch PLAN WORK [--objective FILE] --id ID [--root DIR] [--signals FILE] [--take] [--timeout DURATION] | take ID [--root DIR] [--timeout DURATION] | awake ID TOKEN PAYLOAD [--awakeable-id ID] [--root DIR] | keyed ID SCOPE KEY EVENT PAYLOAD [--event-id ID] [--root DIR] | reset-workspace ABSOLUTE_PATH | list | show ID [--slot SLOT] | cancel ID | receipt ID RECEIPT | reconcile ID [RECEIPT] | answer ID RECEIPT | recover ID [RECEIPT] | observe ID FACT [--slot SLOT] | replay ID [--slot SLOT] | withdraw ID SLOT | abandon ID SLOT RUN | cursors ID [--slot SLOT] | project ID FILE [--slot SLOT] | inventory | archive ID | attach ID PORT TRIGGER REVISION PLAN | links ID | trigger ID PORT TRIGGER 1 | prepare ID PORT TRIGGER 1 | ready ID PORT TRIGGER 1 --role ROLE | barrier ID PORT TRIGGER 1 | activate ID PORT TRIGGER 2 --role ROLE | trigger ID PORT TRIGGER 2 --role ROLE | [--root DIR] subscribe ID PROFILE [--slot SLOT] / annotate ID RECORD [--slot SLOT] / revoke ID SUBSCRIBER REVISION [--slot SLOT] / deltas ID SUBSCRIBER REVISION AFTER LIMIT [--slot SLOT] [--role ROLE] / ack ID SUBSCRIBER REVISION THROUGH [--slot SLOT] [--role ROLE] / menu ID [--slot SLOT] [--role ROLE] / select ID SELECTION [--slot SLOT] [--role ROLE] [--served-checkpoint CHECKPOINT] / decisions ID [--slot SLOT] | --program-root DIR init / drain-copy SOURCE / run PLAN SUBJECT [--input JSON|@FILE] --spec FILE --id ID / show ID / receipt ID RECEIPT / reconcile ID [RECEIPT] / answer ID RECEIPT / recover ID [RECEIPT] / observe ID FACT / inventory / archive ID";

interface Route {
  slotId: string | undefined;
  role: string | undefined;
  path: string | undefined;
  programRoot: string | undefined;
  spec: string | undefined;
  id: string | undefined;
  output: string | undefined;
  input: string | undefined;
  signals: string | undefined;
  timeoutMs: number | undefined;
  /** `--take`: stop the tools a failed cleanup left on what this needs, and take it. */
  onHeld: "take" | undefined;
}

interface ExtraFlags {
  servedCheckpoint: string | undefined;
  eventId: string | undefined;
  awakeableId: string | undefined;
}

function flag(args: string[], key: string): string | undefined {
  const matches = (word: string): boolean => word === key || word.startsWith(`${key}=`);
  const index = args.findIndex(matches);
  const option = args[index];
  if (option === undefined) {
    return undefined;
  }
  args.splice(index, 1);
  let value: string | undefined = option.slice(key.length + 1);
  if (option === key) {
    [value] = args.splice(index, 1);
  }
  if (value === undefined || value.length === 0 || value.startsWith("--") || args.some(matches)) {
    throw new Error(`expected one value for ${key}`);
  }
  return value;
}

function takeFlag(args: string[]): "take" | undefined {
  const index = args.indexOf("--take");
  if (index >= 0) {
    args.splice(index, 1);
    return "take";
  }
}

function launchObjective(args: string[]): string | undefined {
  const legacy = flag(args, "--spec");
  const independent = flag(args, "--objective");
  if (legacy !== undefined && independent !== undefined) {
    throw new Error("Supply only one launch objective");
  }
  return independent ?? legacy;
}

function parseDurationMs(raw: string): number {
  if (raw === "0") {
    return 0;
  }
  const match = DURATION_PATTERN.exec(raw)?.groups;
  const factor = DURATION_UNITS[match?.unit ?? "ms"];
  if (!match || factor === undefined) {
    throw new Error("expected --timeout as 0 or positive duration (e.g. 30000, 30s, 5m, 24h)");
  }
  return Number(match.amount) * factor;
}

function forbidExtraFlags(extras: ExtraFlags): void {
  if (
    extras.servedCheckpoint !== undefined ||
    extras.eventId !== undefined ||
    extras.awakeableId !== undefined
  ) {
    throw new Error(USAGE);
  }
}

function parseClientFlags(args: string[]): {
  readonly route: Route;
  readonly extras: ExtraFlags;
  readonly build: { modules: string | undefined; map: string | undefined };
} {
  const rawTimeout = flag(args, "--timeout");
  let timeoutMs: number | undefined;
  if (rawTimeout !== undefined) {
    timeoutMs = parseDurationMs(rawTimeout);
  }
  const route: Route = {
    path: flag(args, "--root"),
    role: flag(args, "--role"),
    id: flag(args, "--id"),
    output: flag(args, "-o"),
    input: flag(args, "--input"),
    signals: flag(args, "--signals"),
    programRoot: flag(args, "--program-root"),
    spec: launchObjective(args),
    slotId: flag(args, "--slot"),
    timeoutMs,
    onHeld: takeFlag(args),
  };
  const extras: ExtraFlags = {
    servedCheckpoint: flag(args, "--served-checkpoint"),
    eventId: flag(args, "--event-id"),
    awakeableId: flag(args, "--awakeable-id"),
  };
  const build = {
    modules: flag(args, "--modules"),
    map: flag(args, "--map"),
  };
  return { route, extras, build };
}

export type { ExtraFlags, Route };
export { BLOCKING_CLI_ACTIONS, flag, forbidExtraFlags, parseClientFlags, USAGE };
