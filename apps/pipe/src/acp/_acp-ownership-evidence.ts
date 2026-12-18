import { isAside, putBack } from "./_acp-ownership-absences.ts";
import { isExpectedFsError } from "./acp-error.policy.ts";
import { isJsonRecord } from "./acp-json.policy.ts";

/*
 * The evidence a Stop is decided on, as it lies in a runtime folder, for the ownership oracle
 * (`_acp-ownership-model.ts`, `acp-ownership-faults.service.integration.test.ts`): which files are evidence, found by
 * listing the folder and never from a list written here, and the faults a test makes of one of them. A fault is made
 * the way a damaged or foreign record looks to the translator, and is undone by putting back only what it changed, so
 * what the translator itself wrote to the record meanwhile stays.
 */

/** What is wrong with a record. */
type FaultKind =
  /** Readable or writable by others, which the private-record contract refuses. */
  | "refused"
  /** Cut before its final newline. */
  | "truncated"
  /** A name record that names a second launch. */
  | "ambiguous"
  /** An owner record that names another session. */
  | "session"
  /** An owner record whose boot is empty, the nil UUID, or the all-ones UUID. */
  | "bootEmpty"
  | "bootNil"
  | "bootOnes"
  /** An owner record, whole but for one field that says nothing: empty, only spaces, or null. */
  | "sessionEmpty"
  | "sessionBlank"
  | "sessionNull"
  /** Not where it was written: moved aside for a while (`_acp-ownership-absences.ts`), or gone for good. */
  | "hidden"
  | "lost";

/** What a record is evidence of, by where it lies in its folder. */
type EvidenceKind = "owner" | "row" | "name" | "arrival" | "mark" | "other";

interface EvidenceFile {
  readonly path: string;
  /** Its path within its connection's folder. */
  readonly within: string;
  readonly kind: EvidenceKind;
}

/** A fault a test made, and what undoes it. */
interface Fault {
  readonly path: string;
  readonly kind: FaultKind;
  /** What the fault put in the record, or took from it; where a record moved aside is kept. */
  readonly put: string | null;
  /** What the record said there before. */
  readonly was: string;
}

const PRIVATE_MODE = "600";
const OPEN_TO_OTHERS = "644";
/** A mode's bits for its group and for everyone else. */
const OTHERS = 0o100;
const BOOT_NIL = "00000000-0000-0000-0000-000000000000";
const BOOT_ONES = "ffffffff-ffff-ffff-ffff-ffffffffffff";
const FOREIGN_SESSION = "ffffffff-0000-4000-8000-00000000f0f0";
/** Text that names nothing. */
const BLANK = "  ";
/** What a connection needs only while it runs, and no Stop is decided on: its hook and its shims. */
const MACHINERY = new Set([".agents", "bin"]);
const KINDS: readonly { readonly under: string; readonly kind: EvidenceKind }[] = [
  { under: "rows/", kind: "row" },
  { under: "names/", kind: "name" },
  { under: "launches/", kind: "arrival" },
  { under: "signalled/", kind: "mark" },
];

function kindOf(within: string): EvidenceKind {
  if (within === "owner.json") {
    return "owner";
  }
  return KINDS.find((known) => within.startsWith(known.under))?.kind ?? "other";
}

/**
 * Whether `path` is a folder, as the system says of the path itself, a link followed: `test -d`'s own question, put
 * to the system by this process. A spawned `test` stops every run the worker plays side by side for as long as it
 * takes, and a run asks after each operation.
 */
async function isFolder(path: string): Promise<boolean> {
  try {
    return (await Bun.file(path).stat()).isDirectory();
  } catch (error: unknown) {
    if (isExpectedFsError(error)) {
      return false;
    }
    throw error;
  }
}

/** The entries of a folder, by name; none when there is no such folder. */
async function namesIn(dir: string): Promise<readonly string[]> {
  if (!(await isFolder(dir))) {
    return [];
  }
  return [...new Bun.Glob("*").scanSync({ cwd: dir, onlyFiles: false, dot: true })].toSorted();
}

/** The evidence files of one connection's folder, as the folder lists them now. */
async function evidenceIn(dir: string): Promise<readonly EvidenceFile[]> {
  if (!(await isFolder(dir))) {
    return [];
  }
  const found: string[] = [...new Bun.Glob("**/*").scanSync({ cwd: dir, onlyFiles: true, dot: true })];
  return found
    .filter((within) => !within.split("/").some((part) => MACHINERY.has(part)))
    .toSorted((one, other) => one.localeCompare(other))
    .map((within) => ({ path: `${dir}/${within}`, within, kind: kindOf(within) }));
}

/** The name record a launch announced as `name` is bound in, as the witness names it. */
function nameRecordOf(dir: string, name: string): string {
  const digest = new Bun.CryptoHasher("sha256").update(name).digest("hex");
  if (name.includes("/")) {
    return `${dir}/names/task.${digest}`;
  }
  return `${dir}/names/call.${digest}`;
}

/** What the record says, or nothing when there is no such record. */
async function textIn(path: string): Promise<string | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return undefined;
  }
  return await file.text();
}

function chmod(path: string, mode: string): void {
  Bun.spawnSync(["chmod", mode, path]);
}

/** The record as JSON, or nothing when it is none. */
async function recordIn(path: string): Promise<Record<string, unknown> | undefined> {
  const text = await textIn(path);
  if (text === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isJsonRecord(parsed)) {
      return parsed;
    }
    return undefined;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

function fieldOf(record: Record<string, unknown> | undefined, name: string): Record<string, unknown> {
  const field = record?.[name];
  if (isJsonRecord(field)) {
    return field;
  }
  return {};
}

/** Where an owner record says what `kind` changes: the field's holder and its name, and what the fault puts there. */
const OWNER_FAULTS: Partial<
  Record<FaultKind, { readonly holder: string; readonly field: string; readonly put: string | null }>
> = {
  session: { holder: "session", field: "id", put: FOREIGN_SESSION },
  sessionEmpty: { holder: "session", field: "id", put: "" },
  sessionBlank: { holder: "session", field: "id", put: BLANK },
  sessionNull: { holder: "session", field: "id", put: null },
  bootEmpty: { holder: "origin", field: "bootId", put: "" },
  bootNil: { holder: "origin", field: "bootId", put: BOOT_NIL },
  bootOnes: { holder: "origin", field: "bootId", put: BOOT_ONES },
};

/** The owner record with one field of it said otherwise; what the field said before. */
async function ownerWith(
  path: string,
  change: { readonly holder: string; readonly field: string; readonly put: string | null },
): Promise<string | undefined> {
  const record = await recordIn(path);
  if (record === undefined) {
    return undefined;
  }
  const holder = { ...fieldOf(record, change.holder), [change.field]: change.put };
  await Bun.write(path, `${JSON.stringify({ ...record, [change.holder]: holder })}\n`);
  return String(fieldOf(record, change.holder)[change.field] ?? "");
}

/** A second line for a name record: the launch it names, with a token no launch has. */
function secondLineOf(text: string): string {
  const [first = ""] = text.split("\n");
  const [token = "", ...rest] = first.split(" ");
  let last = "0";
  if (token.endsWith("0")) {
    last = "1";
  }
  return `${[token.slice(0, -1) + last, ...rest].join(" ")}\n`;
}

/**
 * Makes `kind` of the record at `path`; nothing when there is no such record, or the fault is not one this record can
 * have (a field of an owner record that is none, a final newline a record does not end with).
 */
async function faulted(path: string, kind: FaultKind): Promise<Fault | undefined> {
  const text = await textIn(path);
  if (text === undefined) {
    return undefined;
  }
  if (kind === "refused") {
    chmod(path, OPEN_TO_OTHERS);
    return { path, kind, put: "", was: "" };
  }
  if (kind === "truncated") {
    if (!text.endsWith("\n")) {
      return undefined;
    }
    await Bun.write(path, text.slice(0, -1));
    return { path, kind, put: "", was: "\n" };
  }
  if (kind === "ambiguous") {
    const put = secondLineOf(text);
    await Bun.write(path, `${text}${put}`);
    return { path, kind, put, was: "" };
  }
  const change = OWNER_FAULTS[kind];
  if (change === undefined) {
    return undefined;
  }
  const was = await ownerWith(path, change);
  if (was === undefined) {
    return undefined;
  }
  return { path, kind, put: change.put, was };
}

/** Whether the fault is still what the record says: the translator may have written the record again since. */
async function isInForce(fault: Fault): Promise<boolean> {
  if (fault.kind === "hidden" || fault.kind === "lost") {
    return await isAside(fault);
  }
  const file = Bun.file(fault.path);
  if (!(await file.exists())) {
    return false;
  }
  if (fault.kind === "refused") {
    return (await file.stat()).mode % OTHERS !== 0;
  }
  const text = await file.text();
  if (fault.kind === "truncated") {
    return !text.endsWith("\n");
  }
  if (fault.kind === "ambiguous") {
    return text.includes(fault.put ?? "");
  }
  const change = OWNER_FAULTS[fault.kind];
  if (change === undefined) {
    return false;
  }
  return fieldOf(await recordIn(fault.path), change.holder)[change.field] === change.put;
}

/** Puts back what the fault changed, where it is still in force. */
async function repaired(fault: Fault): Promise<void> {
  if (!(await isInForce(fault))) {
    return;
  }
  if (fault.kind === "hidden") {
    await putBack(fault);
    return;
  }
  if (fault.kind === "refused") {
    chmod(fault.path, PRIVATE_MODE);
    return;
  }
  const text = await Bun.file(fault.path).text();
  if (fault.kind === "truncated") {
    await Bun.write(fault.path, `${text}${fault.was}`);
    return;
  }
  if (fault.kind === "ambiguous") {
    await Bun.write(fault.path, text.replace(fault.put ?? "", ""));
    return;
  }
  const change = OWNER_FAULTS[fault.kind];
  if (change !== undefined) {
    await ownerWith(fault.path, { ...change, put: fault.was });
  }
}

/** What a row's record says of its launch: the name it may be looked up by, and the launch it is bound to. */
async function rowSaid(
  path: string,
): Promise<{ readonly launchName: string | undefined; readonly launch: string | undefined }> {
  const record = await recordIn(path);
  const said = (name: string): string | undefined => {
    const value = record?.[name];
    if (typeof value === "string") {
      return value;
    }
    return undefined;
  };
  return { launchName: said("launchName"), launch: said("launch") };
}

export type { EvidenceFile, EvidenceKind, Fault, FaultKind };
export { evidenceIn, faulted, isFolder, isInForce, nameRecordOf, namesIn, repaired, rowSaid };
