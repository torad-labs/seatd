import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { hostProcesses } from "../composition/platform.ts";
import { controlLine } from "./_acp-fake.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { leaseOf } from "./_acp-launcher-stop-scene.ts";
import { type End, endEach, endOwned, ownChild, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { type LauncherIdentity, launcherFlagsOf } from "./acp-launcher-identity.policy.ts";

/*
 * A real `seatd-pipe --acp` whose launcher dies. The launcher here is a process of the test's own that the translator
 * is told of as a launcher tells it (`--acp-launcher`), and the translator's parent is the test, which lives on: so
 * the translator's parent never changes, as it does not when a wrapper stands between a launcher and its translator,
 * and its input stays open. Only the host's answer for the launcher's pid can tell it the launcher is gone.
 *
 * The agent it starts ignores SIGTERM and stays after its input ends, as an agent slow to end does: nothing but a
 * kill ends it. That it is gone, and the translator with it, is asked of the system. Nothing waits a count of
 * milliseconds; what a test starts is ended by its own `finally`, and by the file's `afterAll` when Bun timed the
 * test out first (`_acp-owned-processes.ts`). An agent that outlives a failed test ends with the test's folder.
 */

afterAll(endOwned);

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const TEST_TIMEOUT_MS = 20_000;
const GONE = "seatd-pipe: the launcher is gone; closing the session";

type Translator = Bun.Subprocess<"pipe", "ignore", "pipe">;
type AgentKind = "answers" | "never answers" | "ends with its input";

/** Answers each request with a session, and marks `opened` when it is asked to open one. */
function answering(opened: string): readonly string[] {
  return [
    `  case "$line" in *'"session/new"'*) touch '${opened}' ;; esac`,
    `  id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\\([0-9]*\\),.*/\\1/p')`,
    '  [ -n "$id" ] || continue',
    `  printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"sessionId":"agy-1"}}\\n' "$id"`,
  ];
}

/**
 * An agent that writes its pid whole and reads its input, and marks `input-ended` when that ends. One that `answers`
 * opens a session; one that `never answers` leaves the translator opening it. Both ignore SIGTERM and stay once their
 * input ends, for as long as the test's lease is there. One that `ends with its input` is an agent that goes when it
 * is asked to.
 */
function agentOf(root: string, kind: AgentKind): string {
  const lines = ["#!/bin/sh"];
  if (kind !== "ends with its input") {
    lines.push("trap '' TERM");
  }
  lines.push(`echo $$ > '${root}/agent-pid.part'`, `mv '${root}/agent-pid.part' '${root}/agent-pid'`);
  lines.push("while IFS= read -r line; do");
  if (kind === "never answers") {
    lines.push("  :");
  } else {
    lines.push(...answering(`${root}/agy-opened`));
  }
  lines.push("done", `touch '${root}/input-ended'`);
  if (kind !== "ends with its input") {
    lines.push(`while [ -e '${leaseOf(root)}' ]; do sleep 0.1; done`);
  }
  return `${lines.join("\n")}\n`;
}

function isEnded(child: Translator): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** A process of the test's own that a translator is told is its launcher, and which life of its pid it is. */
function standInLauncher(ends: End[]): { readonly identity: LauncherIdentity; die(): Promise<void> } {
  const child = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  ends.push(ownChild(child));
  const read = hostProcesses()?.identity(child.pid);
  if (read?.kind !== "known") {
    throw new Error("the host did not answer for a process the test started");
  }
  return {
    identity: { pid: child.pid, start: read.value.start },
    // Killed and reaped: no process has its pid when this settles.
    die: async (): Promise<void> => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

/** A launched translator told that `launcher` started it, with an agent of `kind`, asked to initialize. */
async function translatorUnder(
  root: string,
  how: { readonly ends: End[]; readonly launcher: LauncherIdentity; readonly kind: AgentKind },
): Promise<Translator> {
  await Bun.$`mkdir -p ${root}/project`.quiet();
  await Bun.write(leaseOf(root), "");
  await Bun.write(`${root}/agent.sh`, agentOf(root, how.kind));
  await Bun.$`chmod 700 ${root}/agent.sh`.quiet();
  const flags = [
    `--acp-bin=${root}/agent.sh`,
    "--agy-reads=off",
    ...launcherFlagsOf({ launcher: how.launcher }),
    "--stands-in-for=/usr/bin/claude",
  ];
  const child = Bun.spawn({
    cmd: [process.execPath, PIPE, "--acp", ...flags],
    cwd: `${root}/project`,
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["TMPDIR", root],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ]),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  how.ends.push(ownChild(child));
  child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
  return child;
}

async function agentPidIn(root: string): Promise<number> {
  return Number.parseInt(await Bun.file(`${root}/agent-pid`).text(), 10);
}

/** Runs `body` in a folder of the test's own, and ends everything registered with it. */
async function inWorld(body: (root: string, ends: End[]) => Promise<void>): Promise<void> {
  const root = `/tmp/seatd-acp-launcher-death-${crypto.randomUUID()}`;
  const ends: End[] = [ownFolder(root)];
  try {
    await body(root, ends);
  } finally {
    endEach(ends);
  }
}

test.each([
  { label: "has a session open", kind: "answers", reached: "agy-opened" },
  { label: "is still opening its agent, which never answers", kind: "never answers", reached: "agent-pid" },
] as const)(
  "a translator that $label when its launcher dies kills its agent and ends, though its parent lives and its input is open",
  async ({ kind, reached }) => {
    await inWorld(async (root, ends) => {
      const launcher = standInLauncher(ends);
      const child = await translatorUnder(root, { ends, launcher: launcher.identity, kind });
      await waitFor(
        () => peerPathExists(`${root}/${reached}`) && peerPathExists(`${root}/agent-pid`),
        `the agent at ${reached}`,
        () => isEnded(child),
      );
      const agent = await agentPidIn(root);
      expect(isProcessRunning(agent)).toBe(true);
      await launcher.die();
      await child.exited;
      // The agent ignores SIGTERM and stays past its input's end: it is gone because it was killed.
      await waitFor(
        () => !isProcessRunning(agent),
        "the agent gone",
        () => false,
      );
      expect(await new Response(child.stderr).text()).toContain(GONE);
    });
  },
  TEST_TIMEOUT_MS,
);

test.each([
  { label: "died before the translator read anything", life: "dead" },
  { label: "is by now another life of its pid", life: "another" },
] as const)(
  "a translator whose launcher $label ends at once and starts no agent, though its parent lives",
  async ({ life }) => {
    await inWorld(async (root, ends) => {
      const launcher = standInLauncher(ends);
      let told = launcher.identity;
      if (life === "dead") {
        await launcher.die();
      } else {
        // The pid still names a process, of another start: as a pid given again to a new process does.
        told = { pid: told.pid, start: `${told.start}1` };
      }
      const child = await translatorUnder(root, { ends, launcher: told, kind: "answers" });
      await child.exited;
      expect(await new Response(child.stderr).text()).toContain(GONE);
      expect(peerPathExists(`${root}/agent-pid`)).toBe(false);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "a translator whose launcher lives is not closed for it: its input's end closes it, and its agent is asked to end as ever",
  async () => {
    await inWorld(async (root, ends) => {
      const launcher = standInLauncher(ends);
      const child = await translatorUnder(root, {
        ends,
        launcher: launcher.identity,
        kind: "ends with its input",
      });
      await waitFor(
        () => peerPathExists(`${root}/agy-opened`),
        "the agent open",
        () => isEnded(child),
      );
      const agent = await agentPidIn(root);
      await child.stdin.end();
      expect(await child.exited).toBe(0);
      await waitFor(
        () => !isProcessRunning(agent),
        "the agent gone",
        () => false,
      );
      expect(await new Response(child.stderr).text()).not.toContain(GONE);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "a translator that is closing its session when its launcher dies kills the agent it was waiting on and ends",
  async () => {
    await inWorld(async (root, ends) => {
      const launcher = standInLauncher(ends);
      const child = await translatorUnder(root, { ends, launcher: launcher.identity, kind: "answers" });
      await waitFor(
        () => peerPathExists(`${root}/agy-opened`),
        "the agent open",
        () => isEnded(child),
      );
      const agent = await agentPidIn(root);
      // The translator's input ends while its launcher lives: it closes its session and asks its agent to end. The
      // agent has read its own input's end and stays, so the session the translator has let go of is still closing.
      await child.stdin.end();
      await waitFor(
        () => peerPathExists(`${root}/input-ended`),
        "the agent's input ended",
        () => isEnded(child),
      );
      expect(isProcessRunning(agent)).toBe(true);
      await launcher.die();
      await child.exited;
      await waitFor(
        () => !isProcessRunning(agent),
        "the agent gone",
        () => false,
      );
      expect(await new Response(child.stderr).text()).toContain(GONE);
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "a translator whose input ends does not leave behind an agent that stays: it ends once the agent is gone",
  async () => {
    await inWorld(async (root, ends) => {
      const launcher = standInLauncher(ends);
      const child = await translatorUnder(root, { ends, launcher: launcher.identity, kind: "answers" });
      await waitFor(
        () => peerPathExists(`${root}/agy-opened`),
        "the agent open",
        () => isEnded(child),
      );
      const agent = await agentPidIn(root);
      // The launcher lives throughout. The agent ignores the request to end and stays past its input's end.
      await child.stdin.end();
      expect(await child.exited).toBe(0);
      // The translator has ended, so its agent has: it was not left to run on behind it.
      expect(isProcessRunning(agent)).toBe(false);
      expect(await new Response(child.stderr).text()).not.toContain(GONE);
    });
  },
  TEST_TIMEOUT_MS,
);
