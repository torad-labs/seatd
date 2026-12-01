import { expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine } from "./_acp-fake.ts";
import { inboxKeyPath, readyWithin } from "./_acp-peer-scene.ts";
import { isPidAliveOnError } from "./acp-error.policy.ts";

/*
 * A real `seatd-pipe --acp` stopped the way the launcher stops an outgoing translator at a model swap
 * (`apps/pipe/src/pipe/pipe-child-stop.service.ts`): its input closed, SIGTERM at once, and SIGKILL 5 s later if it
 * is still there. SIGKILL leaves no code to run, so a hook the bridge started must be gone by then whatever the
 * settings give SessionEnd: a hook asking for 30 s, which Claude Code would wait out, is killed before the launcher's
 * kill, and the record, socket and key are gone too.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** The launcher's own delay before SIGKILL (`SWAP_TERM_TIMEOUT_MS`). */
const LAUNCHER_KILL_MS = 5000;
const HOOK_SLEEP_S = 30;
const TEST_TIMEOUT_MS = 20_000;
const REAP_POLL_MS = 10;
/** How long a killed hook may stay unreaped after the translator is gone, far under the hook's 30 s sleep. */
const REAP_BOUND_MS = 1000;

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

function isGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error: unknown) {
    return isPidAliveOnError(error);
  }
}

async function isGroupGoneWithin(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (isGroupAlive(pid) && Date.now() < until) {
    await Bun.sleep(REAP_POLL_MS);
  }
  return !isGroupAlive(pid);
}

/** A launched translator (it stands in for a program, as only a launcher starts one) whose SessionEnd hook sleeps. */
async function launchedTranslator(root: string): Promise<Bun.Subprocess<"pipe", "ignore", "ignore">> {
  const hook = {
    type: "command",
    command: `echo $$ > '${root}/hook-pid'; sleep ${HOOK_SLEEP_S}`,
    timeout: HOOK_SLEEP_S,
  };
  await Bun.write(`${root}/agent.sh`, agentOf(`${root}/agy-opened`));
  await Bun.write(`${root}/hooks.json`, `{"hooks": {"SessionEnd": [{"hooks": [${JSON.stringify(hook)}]}]}}`);
  await Bun.$`mkdir -p ${root}/project && chmod 700 ${root}/agent.sh`.quiet();
  const flags = [
    `--acp-bin=${root}/agent.sh`,
    `--extra-settings=${root}/hooks.json`,
    "--stands-in-for=/usr/bin/claude",
  ];
  const child = Bun.spawn({
    cmd: [process.execPath, PIPE, "--acp", ...flags],
    cwd: `${root}/project`,
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ]),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
  return child;
}

test(
  "the launcher's EOF, SIGTERM and SIGKILL 5 s later leave no hook alive, though SessionEnd's own timeout is 30 s",
  async () => {
    const root = `/tmp/seatd-acp-launcher-stop-${crypto.randomUUID()}`;
    const child = await launchedTranslator(root);
    const record = `${root}/.claude/sessions/${child.pid}.json`;
    const socket = `${root}/cc-socks/${child.pid}.sock`;
    const key = inboxKeyPath(`${root}/.claude`, child.pid, socket);
    let pid = 0;
    let kill: ReturnType<typeof setTimeout> | undefined;
    try {
      await readyWithin(
        () => peerPathExists(`${root}/agy-opened`) && peerPathExists(key),
        "the agent open and the key",
      );
      // As the launcher stops it: input closed, SIGTERM at once, SIGKILL after its delay if it is still there.
      await child.stdin.end();
      child.kill("SIGTERM");
      kill = setTimeout(() => child.kill("SIGKILL"), LAUNCHER_KILL_MS);
      await readyWithin(() => peerPathExists(`${root}/hook-pid`), "the SessionEnd hook start");
      pid = Number.parseInt(await Bun.file(`${root}/hook-pid`).text(), 10);
      await child.exited;
      expect(await isGroupGoneWithin(pid, REAP_BOUND_MS)).toBe(true);
      expect([socket, key, record].filter(peerPathExists)).toEqual([]);
    } finally {
      clearTimeout(kill);
      if (pid > 0 && isGroupAlive(pid)) {
        process.kill(-pid, "SIGKILL");
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
      await Bun.$`rm -rf ${root}`.quiet();
    }
  },
  TEST_TIMEOUT_MS,
);

/** Where startup is held when the launcher stops the translator, and what is laid to hold it there. */
type StartupStall = "mcp share" | "agy open" | "SessionStart";

type StalledChild = Bun.Subprocess<"pipe", "ignore", "ignore">;

interface StalledTranslator {
  readonly child: StalledChild;
  readonly entered: string;
  readonly fifoWriter: StalledChild | undefined;
}

/** Open a write end, mark the reader's arrival, then hold the pipe open without supplying any bytes. */
function holdShareRead(root: string, entered: string): StalledChild {
  return Bun.spawn({
    cmd: [
      "/bin/sh",
      "-c",
      'exec 3>"$1"; touch "$2"; read -r hold',
      "hold-share",
      `${root}/share.json`,
      entered,
    ],
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
}

/** The marker is written by the FIFO writer, fake agent, or hook once startup really reaches the stall. */
async function stalledAt(root: string, stall: StartupStall): Promise<StalledTranslator> {
  const entered = `${root}/startup-entered`;
  // The translator's own flags first: what follows `--stands-in-for` is the stood-in program's, as the launcher lays it.
  const flags = [`--acp-bin=${root}/agent.sh`, "--agy-reads=off"];
  let agent = agentOf(`${root}/agy-opened`);
  await Bun.$`mkdir -p ${root}/project`.quiet();
  if (stall === "mcp share") {
    await Bun.$`mkfifo ${root}/share.json`.quiet();
    flags.push(`--acp-mcp-share=${root}/share.json`);
  } else if (stall === "agy open") {
    agent = `#!/bin/sh\nwhile IFS= read -r line; do touch '${entered}'; done\n`;
  } else {
    const hook = { type: "command", command: `echo $$ > '${entered}'; sleep ${HOOK_SLEEP_S}` };
    await Bun.write(
      `${root}/hooks.json`,
      `{"hooks": {"SessionStart": [{"hooks": [${JSON.stringify(hook)}]}]}}`,
    );
    flags.push(`--extra-settings=${root}/hooks.json`);
  }
  await Bun.write(`${root}/agent.sh`, agent);
  await Bun.$`chmod 700 ${root}/agent.sh`.quiet();
  flags.push("--stands-in-for=/usr/bin/claude");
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
    stderr: "ignore",
  });
  child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
  let fifoWriter: StalledChild | undefined;
  if (stall === "mcp share") {
    fifoWriter = holdShareRead(root, entered);
  }
  return { child, entered, fifoWriter };
}

test.each(["mcp share", "agy open", "SessionStart"] as const)(
  "stopped while startup waits on its %s, a launched translator ends under the launcher's kill, leaving nothing",
  async (stall) => {
    const root = `/tmp/seatd-acp-startup-stop-${crypto.randomUUID()}`;
    const { child, entered, fifoWriter } = await stalledAt(root, stall);
    let kill: ReturnType<typeof setTimeout> | undefined;
    let pid = 0;
    try {
      await readyWithin(() => peerPathExists(entered), `startup at ${stall}`);
      if (stall === "SessionStart") {
        pid = Number.parseInt(await Bun.file(entered).text(), 10);
      }
      const stoppedAt = Date.now();
      await child.stdin.end();
      child.kill("SIGTERM");
      kill = setTimeout(() => child.kill("SIGKILL"), LAUNCHER_KILL_MS);
      await child.exited;
      expect(child.signalCode).toBeNull();
      expect(Date.now() - stoppedAt).toBeLessThan(LAUNCHER_KILL_MS);
      const left = await Bun.$`ls -A ${root}/cc-socks ${root}/.claude/sessions`.nothrow().quiet().text();
      expect(
        left
          .split("\n")
          .filter((name) => name.endsWith(".sock") || name.endsWith(".key") || name.endsWith(".json")),
      ).toEqual([]);
      expect(await Bun.$`ls ${root}`.text()).not.toContain("seatd-hook-env-");
      // A step held before any hook ran has no group to look at, and passes this as one that is gone.
      expect(pid === 0 || (await isGroupGoneWithin(pid, REAP_BOUND_MS))).toBe(true);
    } finally {
      clearTimeout(kill);
      if (pid > 0 && isGroupAlive(pid)) {
        process.kill(-pid, "SIGKILL");
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
      if (fifoWriter !== undefined) {
        fifoWriter.kill();
        await fifoWriter.exited;
      }
      await Bun.$`rm -rf ${root}`.quiet();
    }
  },
  TEST_TIMEOUT_MS,
);
