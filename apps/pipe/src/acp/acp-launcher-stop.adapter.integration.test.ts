import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine } from "./_acp-fake.ts";
import {
  holdingHook,
  isEnded,
  leaseOf,
  stopAsLauncher,
  type Translator,
  waitHookGone,
} from "./_acp-launcher-stop-scene.ts";
import { type End, endEach, endOwned, ownChild, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { inboxKeyPath } from "./_acp-peer-scene.ts";

/*
 * A real `seatd-pipe --acp` stopped the way the launcher stops an outgoing translator at a model swap: by the
 * launcher's own `stopOutgoingChild` (`apps/pipe/src/pipe/pipe-child-stop.service.ts`), its input closed, SIGTERM at
 * once, and SIGKILL 5 s later if it is still there. SIGKILL leaves no code to run, so a hook the bridge started must
 * be gone by then whatever the settings give SessionEnd: a hook asking for 30 s, which Claude Code would wait out, is
 * killed by the translator, never left to end by its own sleep, and the record, socket and key are gone too.
 *
 * What the launcher's stop answers is what is measured: how the translator ended. How long a process or a reap took
 * on a loaded machine is not, so nothing here waits a count of milliseconds for a process to show something. What a
 * test starts is ended by its own `finally`, and by the file's `afterAll` when Bun timed the test out first
 * (`_acp-owned-processes.ts`).
 */

// A test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const HOOK_TIMEOUT_S = 30;
const TEST_TIMEOUT_MS = 20_000;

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

/** A launched translator (it stands in for a program, as only a launcher starts one) whose SessionEnd hook sleeps. */
async function launchedTranslator(root: string, ends: End[]): Promise<Translator> {
  const hook = {
    type: "command",
    command: holdingHook(root, `${root}/hook-pid`),
    timeout: HOOK_TIMEOUT_S,
  };
  await Bun.$`mkdir -p ${root}/project`.quiet();
  await Bun.write(leaseOf(root), "");
  await Bun.write(`${root}/agent.sh`, agentOf(`${root}/agy-opened`));
  await Bun.write(`${root}/hooks.json`, `{"hooks": {"SessionEnd": [{"hooks": [${JSON.stringify(hook)}]}]}}`);
  await Bun.$`chmod 700 ${root}/agent.sh`.quiet();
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
  ends.push(ownChild(child));
  child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
  return child;
}

test(
  "the launcher's EOF, SIGTERM and SIGKILL 5 s later leave no hook alive, though SessionEnd's own timeout is 30 s",
  async () => {
    const root = `/tmp/seatd-acp-launcher-stop-${crypto.randomUUID()}`;
    const ends: End[] = [ownFolder(root)];
    try {
      const child = await launchedTranslator(root, ends);
      const record = `${root}/.claude/sessions/${child.pid}.json`;
      const socket = `${root}/cc-socks/${child.pid}.sock`;
      const key = inboxKeyPath(`${root}/.claude`, child.pid, socket);
      await waitFor(
        () => peerPathExists(`${root}/agy-opened`) && peerPathExists(key),
        "the agent open and the key",
        () => isEnded(child),
      );
      // The launcher's own stop runs while the SessionEnd hook it asks for starts and is killed.
      const stopping = stopAsLauncher(child);
      await waitFor(
        () => peerPathExists(`${root}/hook-pid`),
        "the SessionEnd hook start",
        () => isEnded(child),
      );
      const pid = Number.parseInt(await Bun.file(`${root}/hook-pid`).text(), 10);
      expect(await stopping).toMatchObject({ said: [] });
      // The lease is held until the folder goes, after this test: only the translator's kill can end the hook before.
      await waitHookGone(process, pid);
      expect([socket, key, record].filter(peerPathExists)).toEqual([]);
    } finally {
      endEach(ends);
    }
  },
  TEST_TIMEOUT_MS,
);

/** Where startup is held when the launcher stops the translator, and what is laid to hold it there. */
type StartupStall = "mcp share" | "agy open" | "SessionStart";

type StalledChild = Translator;

interface StalledTranslator {
  readonly child: StalledChild;
  readonly entered: string;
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
async function stalledAt(root: string, stall: StartupStall, ends: End[]): Promise<StalledTranslator> {
  const entered = `${root}/startup-entered`;
  // The translator's own flags first: what follows `--stands-in-for` is the stood-in program's, as the launcher lays it.
  const flags = [`--acp-bin=${root}/agent.sh`, "--agy-reads=off"];
  let agent = agentOf(`${root}/agy-opened`);
  await Bun.$`mkdir -p ${root}/project`.quiet();
  await Bun.write(leaseOf(root), "");
  if (stall === "mcp share") {
    await Bun.$`mkfifo ${root}/share.json`.quiet();
    flags.push(`--acp-mcp-share=${root}/share.json`);
  } else if (stall === "agy open") {
    agent = `#!/bin/sh\nwhile IFS= read -r line; do touch '${entered}'; done\n`;
  } else {
    const hook = { type: "command", command: holdingHook(root, entered) };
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
  ends.push(ownChild(child));
  child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
  if (stall === "mcp share") {
    ends.push(ownChild(holdShareRead(root, entered)));
  }
  return { child, entered };
}

test.each(["mcp share", "agy open", "SessionStart"] as const)(
  "stopped while startup waits on its %s, a launched translator ends under the launcher's kill, leaving nothing",
  async (stall) => {
    const root = `/tmp/seatd-acp-startup-stop-${crypto.randomUUID()}`;
    const ends: End[] = [ownFolder(root)];
    try {
      const { child, entered } = await stalledAt(root, stall, ends);
      await waitFor(
        () => peerPathExists(entered),
        `startup at ${stall}`,
        () => isEnded(child),
      );
      let pid = 0;
      if (stall === "SessionStart") {
        pid = Number.parseInt(await Bun.file(entered).text(), 10);
      }
      // Ended by its own SIGTERM handling, which is what the launcher's SIGKILL 5 s on would otherwise replace.
      const { exit, said } = await stopAsLauncher(child);
      expect(said).toEqual([]);
      expect(exit.signal).toBeUndefined();
      const left = await Bun.$`ls -A ${root}/cc-socks ${root}/.claude/sessions`.nothrow().quiet().text();
      expect(
        left
          .split("\n")
          .filter((name) => name.endsWith(".sock") || name.endsWith(".key") || name.endsWith(".json")),
      ).toEqual([]);
      expect(await Bun.$`ls ${root}`.text()).not.toContain("seatd-hook-env-");
      // A step held before any hook ran has no group to look at.
      if (pid > 0) {
        await waitHookGone(process, pid);
      }
    } finally {
      endEach(ends);
    }
  },
  TEST_TIMEOUT_MS,
);
