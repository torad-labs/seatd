import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import type { Environment } from "@seatd/protocol/variable-names";
import type { Registration } from "../../actions/managed-launch.service.ts";
import type { PipeIdentityMapping } from "../../stream/pipe-journal.types.ts";
import { launchJournal } from "./pipe-action-ledger.adapter.ts";
import {
  PRIVATE_DIR_MODE,
  readIdentityReceiptSync,
  verifyExistingPrivateJournalDir,
  verifyTrustedAncestors,
} from "./pipe-journal-dir.adapter.ts";
import { privateFolderRefusalSync } from "./private-record.adapter.ts";

const SOURCE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const MAX_DIRECTORY_BYTES = 88;
const encoder = new TextEncoder();

function defaultRoot(env: Environment): string {
  const base = env.XDG_STATE_HOME ?? env.HOME;
  if (base?.startsWith("/") === true && lstatSync(base, { throwIfNoEntry: false })?.isDirectory() === true) {
    const directory = `${realpathSync(base)}/.seatd-pipes`;
    if (encoder.encode(`${directory}/${crypto.randomUUID()}`).length <= MAX_DIRECTORY_BYTES) {
      return directory;
    }
  }
  return `${realpathSync("/tmp")}/seatd-pipes-${process.getuid?.()}`;
}

/** The folder of journals at `root`, made when it is not there yet, and refused when it is not this user's alone. */
function journalFolderAt(root: string): string {
  verifyTrustedAncestors(root, "stream-v2");
  if (privateFolderRefusalSync(root) === "absent") {
    try {
      mkdirSync(root, { mode: PRIVATE_DIR_MODE });
      chmodSync(root, PRIVATE_DIR_MODE);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
    }
  }
  return verifyExistingPrivateJournalDir(root).directory;
}

function sourceRoot(env: Environment): string {
  return journalFolderAt(defaultRoot(env));
}

/** The folder a launch names for its journals. The one it is in may be reached through a link, as macOS's `/tmp` is. */
function journalsAt(directory: string): string {
  const slash = directory.lastIndexOf("/");
  return journalFolderAt(`${realpathSync(directory.slice(0, slash) || "/")}${directory.slice(slash)}`);
}

// Capture advances when a candidate starts; the driver's generation advances
// only on commitment. Registration can precede readiness, or a child can
// exit without ever reaching readiness. Neither permits a later driver.
function matchesChild(identity: PipeIdentityMapping, binding: Registration, isReady: boolean): boolean {
  const { child, driverGeneration } = identity;
  if (
    binding.generation !== binding.child ||
    child < binding.child ||
    driverGeneration > binding.generation
  ) {
    return false;
  }
  return driverGeneration === binding.generation || (!isReady && child === binding.child);
}

// A displayed name alone is never authority to bind a source. Re-read the
// private, checksum-verified launch receipt and match its full registration.
function boundIdentity(directory: string): PipeIdentityMapping {
  const paths = verifyExistingPrivateJournalDir(directory);
  const identity = readIdentityReceiptSync(paths.identityFile);
  const launch = launchJournal(directory).load()?.value;
  const binding = launch?.registration;
  if (
    identity === undefined ||
    binding === undefined ||
    identity.source !== binding.source ||
    identity.episode !== binding.episode ||
    binding.scope !== directory ||
    !matchesChild(identity, binding, launch?.status === "ready") ||
    launch?.request.declaration !== (identity.seat ?? "stream-v2")
  ) {
    throw new Error("journal has no matching launch receipt");
  }
  return identity;
}

function findSource(env: Environment, source: string): string {
  if (!SOURCE.test(source)) {
    throw new Error("expected a source UUID");
  }
  const directory = `${sourceRoot(env)}/${source}`;
  if (boundIdentity(directory).source !== source) {
    throw new Error("source does not match its directory");
  }
  return directory;
}

/** One that cannot be read, as one being removed or made cannot, is said and hides none of the others. */
function listSource(directory: string, name: string): void {
  try {
    const identity = boundIdentity(directory);
    if (identity.source !== name) {
      throw new Error("it is another source's");
    }
    process.stdout.write(`${JSON.stringify({ ...identity, directory })}\n`);
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    process.stderr.write(`seatd-pipe: ${directory} was passed over: ${error.message}\n`);
  }
}

function listSources(env: Environment): void {
  const root = sourceRoot(env);
  for (const name of readdirSync(root)) {
    if (SOURCE.test(name) && lstatSync(`${root}/${name}/launch-1`, { throwIfNoEntry: false }) !== undefined) {
      listSource(`${root}/${name}`, name);
    }
  }
}

export { boundIdentity, findSource, journalsAt, listSources, sourceRoot };
