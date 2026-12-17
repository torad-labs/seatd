import { expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine } from "./_acp-fake.ts";
import { inboxKeyPath } from "./_acp-peer-scene.ts";
import { endingOf, waitUntil } from "./_acp-wait.ts";
import { claudeProjectFolderOf } from "./acp-args.policy.ts";
import { isPidAliveOnError } from "./acp-error.policy.ts";

/*
 * A real `seatd-pipe --acp` under termination while a SessionEnd hook is slow: the session record is withdrawn before
 * any hook is waited for; the wait for SessionEnd and the hooks still running has one bound in all (Claude Code's:
 * SessionEnd's largest own `timeout`, at least 1.5 s), after which the hook is killed and the process exits cleanly;
 * and a second SIGTERM or SIGINT ends the process at once, killing the hooks still running. A second signal that
 * lands while cleanup itself runs skips nothing of it: the record, socket and key are still gone, and so is every
 * process of a hook that was running.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const HOOK_SLEEP_S = 30;
/** Well under the hook's 30 s sleep, and over the 1.5 s SessionEnd gets with no `timeout` of its own. */
const BOUND_MS = 6000;
const SECOND_SIGNAL_MS = 1500;
const SIGTERM_EXIT = 143;
const SIGINT_EXIT = 130;
/** How long a killed hook may stay unreaped once the translator is gone, far under the hook's 30 s sleep. */
const REAP_BOUND_MS = 1000;
const REAP_POLL_MS = 10;
/** Time for a line to reach the bridge and start its transcript write. */
const SETTLE_MS = 300;

/** An agent that answers every ACP request with a session, and marks `opened` when it is asked to open one. */
function agentOf(opened: string): string {
  return [
    "#!/bin/sh",
    "while IFS= read -r line; do",
    `  case "$line" in *'"session/new"'*) touch '${opened}' ;; esac`,
    `  id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\\([0-9]*\\),.*/\\1/p')`,
    '  [ -n "$id" ] || continue',
    `  printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"sessionId":"agy-1"}}\\n' "$id"`,
    "done",
    "",
  ].join("\n");
}

/** A translator whose `agy` has opened, so SessionStart ran and SessionEnd will; by default its SessionEnd hook sleeps. */
async function startedTranslator(
  root: string,
  options: { readonly sessionEndTimeoutS?: number; readonly settings?: string },
): Promise<{
  readonly child: Bun.Subprocess<"pipe", "ignore", "pipe">;
  readonly record: string;
  readonly ended: string;
}> {
  const ended = `${root}/session-end-started`;
  const opened = `${root}/agy-opened`;
  const hook = {
    type: "command",
    command: `touch '${ended}'; sleep ${HOOK_SLEEP_S}`,
    timeout: options.sessionEndTimeoutS,
  };
  const settings = options.settings ?? `{"hooks": {"SessionEnd": [{"hooks": [${JSON.stringify(hook)}]}]}}`;
  await Bun.write(`${root}/agent.sh`, agentOf(opened));
  await Bun.write(`${root}/hooks.json`, settings);
  await Bun.$`mkdir -p ${root}/project && chmod 700 ${root}/agent.sh`.quiet();
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      PIPE,
      "--acp",
      `--acp-bin=${root}/agent.sh`,
      `--extra-settings=${root}/hooks.json`,
    ],
    cwd: `${root}/project`,
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ]),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
  const record = `${root}/.claude/sessions/${child.pid}.json`;
  try {
    await waitUntil(() => peerPathExists(opened) && peerPathExists(record), "the agent open and the record", {
      ending: endingOf(child),
    });
  } catch (error) {
    // The caller never gets the child to stop, so it is stopped here.
    child.kill("SIGKILL");
    await child.exited;
    throw error;
  }
  return { child, record, ended };
}

async function stopped(
  child: Pick<Bun.Subprocess, "exitCode" | "signalCode" | "kill" | "exited">,
  root: string,
): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await child.exited;
  }
  await Bun.$`rm -rf ${root}`.quiet();
}

test("shutdown withdraws the record first, then gives a slow SessionEnd hook with no timeout of its own 1.5 s", async () => {
  const root = `/tmp/seatd-acp-hook-shutdown-${crypto.randomUUID()}`;
  const { child, record, ended } = await startedTranslator(root, {});
  try {
    const signalledAt = Date.now();
    child.kill("SIGTERM");
    await waitUntil(() => peerPathExists(ended));
    expect(peerPathExists(record)).toBe(false);
    expect(await child.exited).toBe(0);
    expect(Date.now() - signalledAt).toBeLessThan(BOUND_MS);
  } finally {
    await stopped(child, root);
  }
});

test.each([
  ["SIGTERM", SIGTERM_EXIT],
  ["SIGINT", SIGINT_EXIT],
] as const)("a second %s during the wait for hooks ends the process at once", async (signal, status) => {
  const root = `/tmp/seatd-acp-hook-second-${crypto.randomUUID()}`;
  const { child, record, ended } = await startedTranslator(root, { sessionEndTimeoutS: HOOK_SLEEP_S });
  try {
    child.kill(signal);
    await waitUntil(() => peerPathExists(ended));
    const secondAt = Date.now();
    child.kill(signal);
    expect(await child.exited).toBe(status);
    expect(Date.now() - secondAt).toBeLessThan(SECOND_SIGNAL_MS);
    expect(peerPathExists(record)).toBe(false);
  } finally {
    await stopped(child, root);
  }
});

/** Whether any process of the group `pid` leads is still there; a killed one the system has not reaped yet counts. */
function isGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error: unknown) {
    return isPidAliveOnError(error);
  }
}

async function isGroupGoneWithin(pid: number, ms: number): Promise<boolean> {
  for (const until = Date.now() + ms; isGroupAlive(pid) && Date.now() < until; ) {
    await Bun.sleep(REAP_POLL_MS);
  }
  return !isGroupAlive(pid);
}

test.each([
  ["SIGTERM", "SIGTERM"],
  ["SIGTERM", "SIGINT"],
] as const)(
  "%s then %s back to back still remove the socket, key and record and kill the running hook",
  async (first, second) => {
    const root = `/tmp/seatd-acp-hook-twice-${crypto.randomUUID()}`;
    const hookPid = `${root}/hook-pid`;
    const hook = { type: "command", command: `echo $$ > '${hookPid}'; sleep ${HOOK_SLEEP_S}`, async: true };
    const settings = `{"hooks": {"SessionStart": [{"hooks": [${JSON.stringify(hook)}]}]}}`;
    const { child, record } = await startedTranslator(root, { settings });
    const socket = `${root}/cc-socks/${child.pid}.sock`;
    const key = inboxKeyPath(`${root}/.claude`, child.pid, socket);
    let pid = 0;
    try {
      await waitUntil(() => peerPathExists(hookPid) && peerPathExists(key));
      pid = Number.parseInt(await Bun.file(hookPid).text(), 10);
      expect([socket, key, record].every(peerPathExists)).toBe(true);
      child.kill(first);
      if (first === second) {
        // The system merges a like signal still pending into the first; a millisecond makes it a second one.
        await Bun.sleep(1);
      }
      child.kill(second);
      await child.exited;
      expect([socket, key, record].filter(peerPathExists)).toEqual([]);
      expect(await isGroupGoneWithin(pid, REAP_BOUND_MS)).toBe(true);
    } finally {
      if (pid > 0 && isGroupAlive(pid)) {
        process.kill(-pid, "SIGKILL");
      }
      await stopped(child, root);
    }
  },
);

test("a second signal during SessionStart removes its private CLAUDE_ENV_FILE and folder before the process exits", async () => {
  const root = `/tmp/seatd-acp-hook-start-${crypto.randomUUID()}`;
  const started = `${root}/session-start-began`;
  const hook = { type: "command", command: `touch '${started}'; sleep ${HOOK_SLEEP_S}` };
  const settings = `{"hooks": {"SessionStart": [{"hooks": [${JSON.stringify(hook)}]}]}}`;
  await Bun.write(`${root}/agent.sh`, agentOf(`${root}/agy-opened`));
  await Bun.write(`${root}/hooks.json`, settings);
  await Bun.$`mkdir -p ${root}/project ${root}/runtime && chmod 700 ${root}/agent.sh`.quiet();
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      PIPE,
      "--acp",
      `--acp-bin=${root}/agent.sh`,
      `--extra-settings=${root}/hooks.json`,
    ],
    cwd: `${root}/project`,
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", `${root}/runtime`],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ]),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
    await waitUntil(() => peerPathExists(started));
    const envFolders = async (): Promise<string> => await Bun.$`ls ${root}/runtime`.text();
    expect(await envFolders()).toContain("seatd-hook-env-");
    child.kill("SIGTERM");
    await Bun.sleep(1);
    child.kill("SIGINT");
    expect([SIGINT_EXIT, SIGTERM_EXIT]).toContain(await child.exited);
    expect(await envFolders()).not.toContain("seatd-hook-env-");
  } finally {
    await stopped(child, root);
  }
});

/** A translator on an agent that never answers a prompt, so a turn stays open while its transcript is written. */
function heldTurnTranslator(root: string, session: string): Bun.Subprocess<"pipe", "pipe", "ignore"> {
  return Bun.spawn({
    cmd: [process.execPath, PIPE, "--acp", `--acp-bin=${root}/agent.sh`, `--session-id=${session}`],
    cwd: `${root}/project`,
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ]),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
}

/** Everything `child` writes to stdout, as it comes. */
function heard(child: Bun.Subprocess<"pipe", "pipe", "ignore">): { text(): string } {
  const said: string[] = [];
  void (async (): Promise<void> => {
    for await (const chunk of child.stdout) {
      said.push(new TextDecoder().decode(chunk));
    }
  })().catch((error: unknown) => {
    reportError(error);
  });
  return { text: (): string => said.join("") };
}

/** Puts a FIFO no one opens to read at the session's transcript, its folder's links resolved as the bridge does. */
async function stallTranscript(root: string, session: string): Promise<void> {
  const project = (await Bun.$`/bin/sh -c ${'cd "$1" && pwd -P'} sh ${`${root}/project`}`.text()).trim();
  const transcript = `${root}/.claude/projects/${claudeProjectFolderOf(project)}/${session}.jsonl`;
  const folder = transcript.slice(0, transcript.lastIndexOf("/"));
  await Bun.$`mkdir -p ${folder} && rm -f ${transcript} && mkfifo ${transcript}`.quiet();
}

test("a transcript in a FIFO's place holds no shutdown: the socket, key and record still go at once", async () => {
  const root = `/tmp/seatd-acp-stalled-${crypto.randomUUID()}`;
  const session = "stalled-1";
  const agent = agentOf(`${root}/agy-opened`).replace(
    '  [ -n "$id" ] || continue',
    '  [ -n "$id" ] || continue\n  case "$line" in *\'"session/prompt"\'*) continue ;; esac',
  );
  await Bun.write(`${root}/agent.sh`, agent);
  await Bun.$`mkdir -p ${root}/project && chmod 700 ${root}/agent.sh`.quiet();
  const child = heldTurnTranslator(root, session);
  const out = heard(child);
  const record = `${root}/.claude/sessions/${child.pid}.json`;
  const socket = `${root}/cc-socks/${child.pid}.sock`;
  const key = inboxKeyPath(`${root}/.claude`, child.pid, socket);
  try {
    child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
    await waitUntil(() => out.text().includes('"subtype":"init"'));
    // An append to that FIFO would wait for good, as on a hung disk.
    await stallTranscript(root, session);
    child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: "stall" } })}\n`);
    await waitUntil(() => out.text().includes('"content":"stall"'));
    await Bun.sleep(SETTLE_MS);
    child.kill("SIGTERM");
    await Bun.sleep(1);
    child.kill("SIGINT");
    const waitHeld = Bun.sleep(SECOND_SIGNAL_MS).then(() => "held" as const);
    expect(await Promise.race([child.exited, waitHeld])).not.toBe("held");
    expect([socket, key, record].filter(peerPathExists)).toEqual([]);
  } finally {
    await stopped(child, root);
  }
});
