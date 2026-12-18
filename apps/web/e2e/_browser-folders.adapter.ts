import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { withinDeadline } from "./_browser-observed.adapter.ts";

/**
 * The folders browser worlds run in. Each names the test process that owns it, by its PID and its start as the host
 * reads it (clock ticks since boot on Linux, microseconds since 1970 on macOS), so a later run can tell a folder whose
 * owner ended without stopping its world (a run the check killed, or a start that timed out) from one whose owner
 * still runs, which is its own.
 */
const FOLDER_PREFIX = "seatd-browser-";
const OWNED_FOLDER = /^seatd-browser-(?<pid>\d+)\.(?<start>\d+)-/u;
/**
 * What a folder's name holds besides the owner: the world's seats' inbox sockets sit under it, in `state/inbox`, and a
 * macOS socket path is at most 103 bytes, so a short random tail tells one world's folder from another's.
 */
const TAIL_LENGTH = 8;
/**
 * Below the 30 s a hook with no budget of its own gets under the runner's `--timeout=30000` (Bun's own default is
 * 5 s), so the removal's own failure is the one reported.
 */
const REMOVE_TIMEOUT_MS = 20_000;

/** A service a world started, leading a process group of its own. */
interface Service {
  readonly pid: number;
  readonly exitCode: number | null;
}

/** The folders this test process made and has not removed, with the services their worlds started. */
const unremoved = new Map<string, () => readonly Service[]>();
const exitHook: { isSet: boolean } = { isSet: false };

/** When the process started, as the host reads it, or undefined when no such process runs. */
function startOf(pid: number): string | undefined {
  const facts = ofThisPlatform({ linux: createLinuxProcessFacts, darwin: createDarwinProcessFacts })();
  const read = facts.fact(pid);
  if (read.kind !== "known") {
    return undefined;
  }
  return read.value.start;
}

/**
 * Removes `folder`, failing by name if `rm` has not ended within a deadline shorter than the hook budget the runner's
 * `--timeout=30000` gives the preload's `afterAll`, the shortest a removal runs under. Bun's own default is 5 s.
 */
async function removeFolder(folder: string): Promise<void> {
  const removal = Bun.spawn(["/bin/rm", "-rf", "--", folder], { stdout: "ignore", stderr: "pipe" });
  const exited = withinDeadline(removal.exited, {
    limitMs: REMOVE_TIMEOUT_MS,
    description: `rm -rf ${folder} (pid ${removal.pid}) to end`,
  });
  if ((await exited) !== 0) {
    throw new Error(`Browser folder ${folder} was not removed: ${await new Response(removal.stderr).text()}`);
  }
}

/** Removes the folders of browser worlds whose owning test process has ended. */
async function removeAbandonedFolders(): Promise<void> {
  for await (const name of new Bun.Glob(`${FOLDER_PREFIX}*`).scan({ cwd: "/tmp", onlyFiles: false })) {
    const owner = OWNED_FOLDER.exec(name)?.groups;
    if (owner?.pid !== undefined && startOf(Number(owner.pid)) !== owner.start) {
      await removeFolder(`/tmp/${name}`);
    }
  }
}

/** Ends one of this process's own service groups, which may already have ended. */
function endGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return;
    }
    throw error;
  }
}

/** When the test process exits with worlds it never stopped, ends their services and removes their folders. */
function removeAtExit(): void {
  for (const [folder, services] of unremoved) {
    // Only services still running: a stopped one's PID may since lead another process's group.
    for (const service of services()) {
      if (service.exitCode === null) {
        endGroup(service.pid);
      }
    }
    Bun.spawnSync(["/bin/rm", "-rf", "--", folder]);
  }
}

/**
 * A new folder for a world this test process owns, named once the folders of ended owners are gone.
 * `services` names the world's services, those still running ended with it if the process exits first.
 */
async function ownedBrowserFolder(services: () => readonly Service[]): Promise<string> {
  await removeAbandonedFolders();
  const folder = `/tmp/${FOLDER_PREFIX}${process.pid}.${startOf(process.pid)}-${crypto.randomUUID().slice(0, TAIL_LENGTH)}`;
  if (!exitHook.isSet) {
    exitHook.isSet = true;
    process.once("exit", removeAtExit);
  }
  unremoved.set(folder, services);
  return folder;
}

/** The world in `folder` was stopped and its folder removed. */
function forgetBrowserFolder(folder: string): void {
  unremoved.delete(folder);
}

export { forgetBrowserFolder, ownedBrowserFolder, removeFolder };
