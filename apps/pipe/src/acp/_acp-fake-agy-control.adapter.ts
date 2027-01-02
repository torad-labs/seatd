import { CONTROL_VARIABLE, FAKE_AGY_PROGRAM, STALLS } from "./_acp-fake-agy.adapter.ts";
import type { FakeAgyCue, FakeAgyPlan } from "./_acp-fake-agy-wire.adapter.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

/*
 * How a test has its stand-in `agy` (`_acp-fake-agy.adapter.ts`): laid as an executable in the test's own folder with
 * a plan of what it does by itself, cued while it runs, and read from its log once it has gone. Every one started from
 * the folder ends with the folder.
 */

const ANNOUNCED = new Bun.Glob("agy-*.json");

interface Announcement {
  readonly pid: number;
  /** The translator that started it. */
  readonly ppid: number;
  readonly port: number;
}

/** One `agy` process that was started, by the control port it announced. */
interface FakeAgy extends Omit<Announcement, "port"> {
  cue(cue: FakeAgyCue): Promise<JsonRecord>;
}

function controlOf(root: string): string {
  return `${root}/agy-control`;
}

/** The program a translator runs for `agy`: `<root>/bin/agy`, for `--agy-bin` or a PATH. */
async function layFakeAgy(root: string, plan: FakeAgyPlan): Promise<string> {
  const agy = `${root}/bin/agy`;
  await Bun.write(`${controlOf(root)}/plan.json`, JSON.stringify(plan));
  await Bun.write(
    agy,
    `#!/bin/sh\n${CONTROL_VARIABLE}='${controlOf(root)}' exec '${process.execPath}' '${FAKE_AGY_PROGRAM}' "$@"\n`,
  );
  Bun.spawnSync(["/bin/chmod", "700", agy]);
  return agy;
}

/** The password store leaves the next `times` that `agy` asks it without an answer. */
async function stallStore(root: string, times: number): Promise<void> {
  await Bun.write(`${controlOf(root)}/${STALLS}`, String(times));
}

/** How many `agy` processes started from the folder found no account. */
async function signedOutIn(root: string): Promise<number> {
  return (await agyLogIn(root)).filter((entry) => entry.event === "found no account").length;
}

async function cueOf(port: number, cue: FakeAgyCue): Promise<JsonRecord> {
  const response = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify(cue) });
  const answer: unknown = await response.json();
  if (!isJsonRecord(answer)) {
    throw new Error(`fake agy answered ${cue.cue} with no object`);
  }
  if (typeof answer.error === "string") {
    throw new Error(`fake agy refused ${cue.cue}: ${answer.error}`);
  }
  return answer;
}

/** Whether the process is still there to be asked: only "no such process" says it is not. */
function isThere(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

/** How many `agy` processes were started from the folder, running or not. */
function agysStartedIn(root: string): number {
  return [...ANNOUNCED.scanSync({ cwd: controlOf(root) })].length;
}

/** The `agy` processes started from the folder that still run, oldest first. */
async function agysIn(root: string): Promise<readonly FakeAgy[]> {
  const agys: FakeAgy[] = [];
  for (const name of [...ANNOUNCED.scanSync({ cwd: controlOf(root) })].toSorted()) {
    const { pid, ppid, port }: Announcement = await Bun.file(`${controlOf(root)}/${name}`).json();
    if (isThere(pid)) {
      agys.push({ pid, ppid, cue: (cue: FakeAgyCue): Promise<JsonRecord> => cueOf(port, cue) });
    }
  }
  return agys;
}

/**
 * Ends every `agy` started from the folder, and removes the folder once nothing writes in it any more. What an `agy`
 * started may outlive it by a moment: a hook it asked, whose HOME the folder is, or the shell that writes its log. A
 * folder something writes in while it is removed is not empty when its turn comes, and is then removed again.
 */
async function removeAgyFolder(root: string): Promise<void> {
  // Each ends once its plan is gone.
  await Bun.$`rm -f ${controlOf(root)}/plan.json`.quiet();
  await waitUntil(async () => (await agysIn(root)).length === 0, "the folder's agys ending");
  await waitUntil(
    async () => (await Bun.$`rm -rf ${root}`.quiet().nothrow()).exitCode === 0,
    "the folder being removed",
  );
}

/** What every `agy` started from the folder did, in order. */
async function agyLogIn(root: string): Promise<readonly JsonRecord[]> {
  const log = Bun.file(`${controlOf(root)}/log.jsonl`);
  if (!(await log.exists())) {
    return [];
  }
  return (await log.text()).split("\n").flatMap((line): readonly JsonRecord[] => {
    const entry = parseJsonRecordLine(line);
    if (entry === undefined) {
      return [];
    }
    return [entry];
  });
}

/** Whether some `agy` started from the folder has done that. */
async function hasAgyDone(
  root: string,
  event: "started" | "opened" | "left unread" | "input ended",
): Promise<boolean> {
  return (await agyLogIn(root)).some((entry) => entry.event === event);
}

/** A message `agy` was given, and what it was told beside it. */
interface GivenMessage {
  readonly conversation: string;
  readonly text: string;
  readonly told: readonly string[];
}

/** Every message any `agy` started from the folder was given. */
async function messagesGivenIn(root: string): Promise<readonly GivenMessage[]> {
  return (await agyLogIn(root))
    .filter((entry) => entry.event === "message")
    .map((entry) => ({
      conversation: stringField(entry, "conversation") ?? "",
      text: stringField(entry, "text") ?? "",
      told: arrayField(entry, "told").filter((told) => typeof told === "string"),
    }));
}

export type { FakeAgy, GivenMessage };
export {
  agyLogIn,
  agysIn,
  agysStartedIn,
  hasAgyDone,
  isThere,
  layFakeAgy,
  messagesGivenIn,
  removeAgyFolder,
  signedOutIn,
  stallStore,
};
