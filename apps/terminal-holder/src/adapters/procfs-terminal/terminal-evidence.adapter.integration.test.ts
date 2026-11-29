import { describe, expect, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import {
  type EvidenceWorld,
  type ProgramKind,
  terminalEvidenceContract,
  type WorldTerminal,
} from "#features/terminals/terminal-evidence.contract.ts";
import type { TerminalEvidence, TerminalWatch } from "#features/terminals/terminal-evidence.port.ts";
import { BASH, launchOn, POLL_MS, startOf, WAIT_MS } from "./_procfs-terminal-world.ts";
import { createProcfsTerminalEvidence } from "./terminal-evidence.adapter.ts";

/*
 * Linux's terminal evidence against the contract, over real programs on real pseudo-terminals, each launched through
 * the evidence's bracket as the holder's launcher does it; then what only Linux's /proc reader can get wrong.
 */

const TEST_MS = 20_000;
const TTY_PATH = /^\/dev\/pts\/[0-9]+$/u;

/** The terminal device a process reads as its standard input, as a path. */
async function inputPath(pid: number): Promise<string> {
  const link = Bun.spawn(["readlink", `/proc/${pid}/fd/0`], { stdout: "pipe", stderr: "pipe" });
  const target = (await new Response(link.stdout).text()).trim();
  if ((await link.exited) !== 0 || !TTY_PATH.test(target)) {
    throw new Error(`process ${pid} reads no terminal: ${target}`);
  }
  return target;
}

/** A shell whose input is another shell's terminal, once its own standard input is that terminal. */
async function readingAnother(evidence: TerminalEvidence): Promise<WorldTerminal> {
  const other = await launchOn(evidence, BASH);
  const shell = await launchOn(evidence, BASH);
  const target = await inputPath(other.subprocess.pid);
  shell.write(`exec 0<${target}\r`);
  const deadline = Date.now() + WAIT_MS;
  const peer = await Bun.file(target).stat();
  for (;;) {
    const input = await Bun.file(`/proc/${shell.subprocess.pid}/fd/0`).stat();
    if (input.dev === peer.dev && input.ino === peer.ino && input.rdev === peer.rdev) {
      break;
    }
    if (Date.now() > deadline) {
      throw new Error("the shell did not take the other terminal as its input");
    }
    await Bun.sleep(POLL_MS);
  }
  return {
    pid: shell.subprocess.pid,
    watch: shell.watch,
    end: async (): Promise<void> => {
      await Promise.all([shell.end(), other.end()]);
    },
  };
}

const ARGV: Readonly<Record<Exclude<ProgramKind, "reading-another-terminal">, readonly string[]>> = {
  "at-prompt": BASH,
  computing: [...BASH, "-c", "while :; do :; done"],
  sleeping: [...BASH, "-c", "sleep 60"],
};

function linuxWorld(): EvidenceWorld {
  const facts = createLinuxProcessFacts();
  const evidence = createProcfsTerminalEvidence({ facts });
  return {
    evidence,
    facts,
    launch: async (kind: ProgramKind): Promise<WorldTerminal> => {
      if (kind === "reading-another-terminal") {
        return await readingAnother(evidence);
      }
      const launched = await launchOn(evidence, ARGV[kind]);
      await Bun.sleep(POLL_MS);
      return { pid: launched.subprocess.pid, watch: launched.watch, end: launched.end };
    },
    pass: (ms: number): Promise<void> => Bun.sleep(ms),
    nowMs: (): number => performance.now(),
  };
}

/** Asks until the watch proves a wait, or fails once the shell had time enough to reach its prompt. */
async function untilProven(watch: TerminalWatch, start: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const answer = await watch.observe(start);
    if (answer.hasTerminalInputWait) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`the shell was never seen waiting at its prompt: ${answer.reason}`);
    }
    await Bun.sleep(POLL_MS);
  }
}

testsOn("linux", () => {
  terminalEvidenceContract("Linux, over /proc", linuxWorld);

  describe("Linux's terminal evidence", () => {
    test(
      "a shell proven waiting is not, once its terminal is closed",
      async () => {
        const evidence = createProcfsTerminalEvidence({ facts: createLinuxProcessFacts() });
        const shell = await launchOn(evidence, BASH);
        try {
          const start = startOf(shell.subprocess.pid);
          await untilProven(shell.watch, start);
          await shell.close();
          expect(await shell.watch.observe(start)).toMatchObject({ hasTerminalInputWait: false });
        } finally {
          await shell.end();
        }
      },
      TEST_MS,
    );

    test(
      "a program that refuses inspection of its memory stays unknown, without weakening permissions",
      async () => {
        const evidence = createProcfsTerminalEvidence({ facts: createLinuxProcessFacts() });
        const reader = await launchOn(evidence, [
          "/usr/bin/python3",
          "-c",
          "import ctypes,sys; ctypes.CDLL(None).prctl(4,0,0,0,0); print('ready',flush=True); sys.stdin.readline()",
        ]);
        try {
          await Bun.sleep(POLL_MS);
          const start = startOf(reader.subprocess.pid);
          expect(await reader.watch.observe(start)).toMatchObject({ hasTerminalInputWait: false });
        } finally {
          await reader.end();
        }
      },
      TEST_MS,
    );
  });
});
