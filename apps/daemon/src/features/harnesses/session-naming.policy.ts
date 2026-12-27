import { type Fields, isFields, optional, readFields, readText } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { readFlagList } from "./configured-profile-fields.policy.ts";
import type { HarnessProfile, SessionNameFile, SessionNaming } from "./harness.types.ts";

/*
 * `sessions.name` in a harness profile (docs/architecture.md section 2): how a session is named at launch, where its
 * names are kept, which of them a person gave, and the entry seatd writes to name it. Every fact about a program's
 * names is this data, so a harness release that moves one needs a profile patch, never a seatd release.
 */

const NAMING_KEYS: readonly string[] = [
  "launch",
  "flags",
  "file",
  "match",
  "sessionField",
  "nameField",
  "entry",
  "isFirstEntryOwn",
];
const NAME_PLACEHOLDER = "{name}";
const SESSION_PLACEHOLDER = "{session}";
const NOW_PLACEHOLDER = "{now}";
const TRANSCRIPT_FILE = "transcript";

function readStringMap(raw: unknown, at: string): Result<Readonly<Record<string, string>>, string> {
  if (!isFields(raw)) {
    return err(`${at} must be an object of strings`);
  }
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      return err(`${at}.${key} must be a string`);
    }
    entries.push([key, value]);
  }
  return ok(Object.fromEntries(entries));
}

function readLaunch(raw: unknown): Result<readonly string[], string> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((arg) => typeof arg !== "string")) {
    return err("sessions.name.launch must be a non-empty list of arguments");
  }
  const args: readonly string[] = raw.filter((arg): arg is string => typeof arg === "string");
  if (!args.some((arg) => arg.includes(NAME_PLACEHOLDER))) {
    return err(`sessions.name.launch must hold ${NAME_PLACEHOLDER}`);
  }
  return ok(args);
}

function readFile(raw: unknown): Result<SessionNameFile, string> {
  const path = readText(raw, "sessions.name.file");
  if (!path.ok) {
    return path;
  }
  if (path.value === TRANSCRIPT_FILE) {
    return ok({ kind: "transcript" });
  }
  return ok({ kind: "shared", path: path.value });
}

function readEntry(
  raw: unknown,
  fields: { readonly session: string; readonly name: string },
): Result<Readonly<Record<string, string>>, string> {
  const entry = readStringMap(raw, "sessions.name.entry");
  if (!entry.ok) {
    return entry;
  }
  if (entry.value[fields.name] !== NAME_PLACEHOLDER || entry.value[fields.session] !== SESSION_PLACEHOLDER) {
    return err(
      `sessions.name.entry must put ${NAME_PLACEHOLDER} in its nameField and ${SESSION_PLACEHOLDER} in its sessionField`,
    );
  }
  return entry;
}

function readFieldNames(fields: Fields): Result<{ readonly session: string; readonly name: string }, string> {
  const session = readText(fields.sessionField, "sessions.name.sessionField");
  if (!session.ok) {
    return session;
  }
  const name = readText(fields.nameField, "sessions.name.nameField");
  if (!name.ok) {
    return name;
  }
  return ok({ session: session.value, name: name.value });
}

/** `sessions.name`, or why it cannot be read. */
function readSessionNaming(raw: unknown): Result<SessionNaming, string> {
  const fields = readFields(raw, { at: "sessions.name", keys: NAMING_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const naming = fields.value;
  const launch = optional(naming.launch, readLaunch);
  if (!launch.ok) {
    return launch;
  }
  const flags = readFlagList(naming.flags ?? [], "sessions.name.flags");
  if (!flags.ok) {
    return flags;
  }
  const file = readFile(naming.file);
  if (!file.ok) {
    return file;
  }
  const match = readStringMap(naming.match ?? {}, "sessions.name.match");
  if (!match.ok) {
    return match;
  }
  const names = readFieldNames(naming);
  if (!names.ok) {
    return names;
  }
  const entry = readEntry(naming.entry, names.value);
  if (!entry.ok) {
    return entry;
  }
  if (naming.isFirstEntryOwn !== undefined && typeof naming.isFirstEntryOwn !== "boolean") {
    return err("sessions.name.isFirstEntryOwn must be a boolean");
  }
  return ok({
    launch: launch.value,
    flags: flags.value,
    file: file.value,
    match: match.value,
    sessionField: names.value.session,
    nameField: names.value.name,
    entry: entry.value,
    isFirstEntryOwn: naming.isFirstEntryOwn === true,
  });
}

/** A profile's `sessions.name`, undefined where its sessions name none or are no object at all. */
function readProfileNaming(sessions: unknown): Result<SessionNaming | undefined, string> {
  if (!isFields(sessions)) {
    return ok(undefined);
  }
  return optional(sessions.name, readSessionNaming);
}

/**
 * The naming a process launched as `executable` gets from its arguments: its harness's, when it is the profile's own
 * program. A program that shares the profile as an executable alias keeps its argv as launched
 * (docs/harness-profiles.md), so its session is named by an entry instead, as Codex's is.
 */
function launchNamingOf(profile: HarnessProfile | undefined, executable: string): SessionNaming | undefined {
  const naming = profile?.sessionNaming;
  if (naming?.launch === undefined || profile?.executable.kind !== "bareName") {
    return undefined;
  }
  if (executable.slice(executable.lastIndexOf("/") + 1) !== profile.executable.name) {
    return undefined;
  }
  return naming;
}

/** The marker after which every argument is a positional one, never an option. */
const END_OF_OPTIONS = "--";

/** Where the options end: the place of the first `--`, or past the last argument when there is none. */
function optionsEndOf(args: readonly string[]): number {
  const end = args.indexOf(END_OF_OPTIONS);
  if (end === -1) {
    return args.length;
  }
  return end;
}

/** Whether the launch's options name its session already: a naming flag alone, or as `--flag=value`. */
function isSessionNamedIn(naming: SessionNaming, args: readonly string[]): boolean {
  return args
    .slice(0, optionsEndOf(args))
    .some((arg) => naming.flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
}

/**
 * The name the launch's own arguments set with a naming flag (`--name X` or `-n X`, alone or as `--flag=value`),
 * undefined when none does or the flag took no value. That name is the launch speaking, never a person's naming
 * (docs/architecture.md section 2): the seat keeps the name it was declared as while the session's newest is it.
 */
function launchNameIn(naming: SessionNaming, args: readonly string[]): string | undefined {
  const options = args.slice(0, optionsEndOf(args));
  const at = options.findIndex((option) =>
    naming.flags.some((own) => option === own || option.startsWith(`${own}=`)),
  );
  const named = options[at];
  if (at === -1 || named === undefined) {
    return undefined;
  }
  const attached = naming.flags.find((own) => named.startsWith(`${own}=`));
  if (attached !== undefined) {
    return named.slice(attached.length + 1);
  }
  return options[at + 1];
}

/**
 * The arguments a seat's process is launched with: its own, with the naming ones and the seat's name after its
 * options and before a `--`, after which they would be positional, unless the harness names a session only by an
 * entry or the arguments name it already (docs/architecture.md section 3).
 */
function namedLaunchArgs(
  naming: SessionNaming | undefined,
  launch: { readonly args: readonly string[]; readonly name: string },
): readonly string[] {
  const { args, name } = launch;
  if (naming?.launch === undefined || isSessionNamedIn(naming, args)) {
    return args;
  }
  const named = naming.launch.map((arg) => arg.replaceAll(NAME_PLACEHOLDER, name));
  return args.toSpliced(optionsEndOf(args), 0, ...named);
}

/** The entry that names `session` `name`, written at `now`, as one line of JSON. */
function namingEntryOf(
  naming: SessionNaming,
  values: { readonly name: string; readonly session: string; readonly now: string },
): string {
  const entry = Object.fromEntries(
    Object.entries(naming.entry).map(([key, value]) => [
      key,
      value
        .replaceAll(NAME_PLACEHOLDER, values.name)
        .replaceAll(SESSION_PLACEHOLDER, values.session)
        .replaceAll(NOW_PLACEHOLDER, values.now),
    ]),
  );
  return JSON.stringify(entry);
}

export { launchNameIn, launchNamingOf, NAMING_KEYS, namedLaunchArgs, namingEntryOf, readProfileNaming };
