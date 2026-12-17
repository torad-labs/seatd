import { afterAll, expect, test } from "bun:test";
import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import { hostProcesses } from "../composition/platform.ts";
import { stopNamed, stopsUnder } from "./_acp-launch-stops-scene.ts";
import {
  heard,
  inScene,
  isProcessRunning,
  isRunning,
  launchCall,
  ownGroup,
} from "./_acp-launch-witness-scene.ts";
import { endOwned, ownFolder } from "./_acp-owned-processes.ts";
import type { CommandStopResult } from "./acp-session-deps.types.ts";

/*
 * What a person who presses Stop is told of a command at the edge of its own end: real jobs, the real hook and shim,
 * and the host's own process reads. A command that ends as the Stop reaches it was stopped or was no longer running,
 * and is said to be one of those, never that it could not be told which processes are its own: the host reads a
 * process in its last moment one way in every read (`process-exit.integration.test.ts`, @seatd/host). A command whose
 * process the host truly does not answer for is still said to be unknown, and is sent nothing.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** A stop given this long always sees a command end that does end, and answers as soon as it has. */
const UNTIL_SEEN_MS = 60_000;
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
const RACES = 8;
const SERVE = "echo ready; exec sleep 600";
/**
 * Says each stop signal it is sent, and goes on until the file `go` is there; then says it is done and ends by itself.
 * A signal sent before `go` was made is said before `done`: the shell runs its trap as the command it waits on ends,
 * before it looks for the file again.
 */
function countingUntil(go: string): string {
  return `trap 'echo term' TERM; echo ready; while [ ! -e ${go} ]; do sleep 0.05; done; echo done`;
}
const UNREAD: Read<never> = { kind: "unreadable", reason: "the host did not answer for this process" };

/** The host's own process reads, but for the ones given, which the host is taken not to answer. */
function hostReadsBut(
  unread: Partial<Pick<ProcessFacts, "fact" | "identity">>,
): () => ProcessFacts | undefined {
  return (): ProcessFacts | undefined => {
    const facts = hostProcesses();
    if (facts === undefined) {
      return undefined;
    }
    return { ...facts, ...unread };
  };
}

test("stops that race their commands' own exits each say stopped or not running, and a neighbour runs on", async () => {
  await inScene(PLAIN, async (scene) => {
    const neighbour = await launchCall(scene, { callId: "call-ending-neighbour", command: SERVE });
    await heard(neighbour).until("ready");
    const stops = stopsUnder({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      observeMs: UNTIL_SEEN_MS,
    });
    const answers: CommandStopResult["outcome"][] = [];
    for (let race = 0; race < RACES; race += 1) {
      const callId = `call-ending-${race}`;
      const child = await launchCall(scene, { callId, command: "echo ready" });
      // Not awaited to its end: the stop arrives while the command is ending, or just after.
      answers.push((await stopNamed(stops, callId)).outcome);
      await child.exited;
    }
    expect(answers.filter((outcome) => outcome !== "stopped" && outcome !== "none")).toEqual([]);
    expect(isProcessRunning(neighbour.pid)).toBe(true);
    expect(isRunning(neighbour)).toBe(true);
  });
});

test.each([
  { read: "life", unread: { fact: (): Read<never> => UNREAD } },
  { read: "identity", unread: { identity: (): Read<never> => UNREAD } },
])(
  "a command whose shell's $read the host does not answer for is answered unverified, sent nothing, and runs on",
  async ({ unread }) => {
    const folder = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-stop-unanswered-${crypto.randomUUID()}`;
    const endFolder = ownFolder(folder);
    try {
      await inScene(PLAIN, async (scene) => {
        const go = `${folder}/go`;
        const child = await launchCall(scene, { callId: "call-unanswered", command: countingUntil(go) });
        const endGroup = ownGroup(process, child);
        try {
          const said = heard(child);
          await said.until("ready");
          const stops = stopsUnder({
            witnessDir: scene.witness.dir,
            facts: hostReadsBut(unread),
            observeMs: AT_ONCE_MS,
          });
          const { outcome } = await stopNamed(stops, "call-unanswered");
          const isStillRunning = isProcessRunning(child.pid);
          stops.close();
          // The job is let end by itself: what it said by then holds every signal sent to it before.
          await Bun.write(go, "");
          const lines = (await said.rest()).split("\n");
          await child.exited;
          expect({
            outcome,
            isStillRunning,
            signals: lines.filter((line) => line === "term").length,
            isDone: lines.includes("done"),
            exitCode: child.exitCode,
          }).toEqual({ outcome: "unverified", isStillRunning: true, signals: 0, isDone: true, exitCode: 0 });
        } finally {
          endGroup();
        }
      });
    } finally {
      endFolder();
    }
  },
);

test("a command that runs is stopped by its one signal, and is said stopped once it has ended", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await launchCall(scene, { callId: "call-running", command: SERVE });
    await heard(child).until("ready");
    const stops = stopsUnder({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      observeMs: UNTIL_SEEN_MS,
    });
    expect((await stopNamed(stops, "call-running")).outcome).toBe("stopped");
    expect(isProcessRunning(child.pid)).toBe(false);
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
  });
});
