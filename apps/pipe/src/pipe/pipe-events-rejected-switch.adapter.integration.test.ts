import { expect, test } from "bun:test";
import type { PipeEvent } from "@seatd/protocol/pipe-events";
import { launchJournal } from "../adapters/host-files/pipe-action-ledger.adapter.ts";
import { boundIdentity } from "../adapters/host-files/pipe-sources.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { pipeHost } from "../composition/platform.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { hostDeps } from "./_pipe-host.ts";
import { CALLER_ENV, GROUP, SCOPE, SEAT, SEAT_TOKEN, until } from "./_pipe-scene.ts";
import { type StandIn, standIn } from "./_pipe-stand-in.ts";
import { ownStateHome, type StateHome } from "./_pipe-state-home.ts";
import { DESKTOP_SESSION, INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const REJECTED_EXIT = 4;
const SECOND_CHILD = 2;
const THIRD_CHILD = 3;
function runShell(script: string, target: string): void {
  const ran = Bun.spawnSync(["/bin/sh", "-c", script, "--", target]);
  if (ran.exitCode !== 0) {
    throw new Error(`shell helper failed (${ran.exitCode}): ${ran.stderr.toString()}`);
  }
}

async function writeScript(path: string, body: string): Promise<string> {
  await Bun.write(path, `#!/bin/sh\n${body}\n`);
  runShell('chmod 755 "$1"', path);
  return path;
}

async function firstChunk(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const first = await reader.read();
  reader.releaseLock();
  if (first.done) {
    throw new Error("subscriber ended before the first event");
  }
  return first.value;
}

interface SwitchFixture {
  readonly folder: string;
  readonly eventsDir: string;
  readonly plain: string;
  readonly stopFile: string;
  readonly daemon: StandIn;
  readonly state: StateHome;
}

async function createSwitchFixture(): Promise<SwitchFixture> {
  const folder = `${await realPathOf("/tmp")}/pipe-rej-sw-${crypto.randomUUID()}`;
  const eventsDir = `${folder}/events`;
  const stopFile = `${folder}/stop-rollback`;
  runShell('mkdir -m 700 "$1"', folder);
  const wrapper = await writeScript(`${folder}/wrap.sh`, 'shift\nshift\nexec "$@"');
  const plain = await writeScript(
    `${folder}/plain.sh`,
    `trap 'exit 0' TERM\nwhile [ ! -e "${stopFile}" ]; do sleep 0.05; done\nexit 0`,
  );
  const badTranslator = await writeScript(`${folder}/bad.sh`, `printf unread\nexit ${REJECTED_EXIT}`);
  const daemon = await standIn({
    pipeSpawn: {
      ok: true,
      result: {
        seat: SEAT,
        token: SEAT_TOKEN,
        argv: [wrapper, `--into=${SCOPE}`, "--", plain, ...PLAIN_ARGS],
        env: Object.fromEntries([
          ["SEATD_SEAT", SEAT],
          ["SEATD_SEAT_TOKEN", SEAT_TOKEN],
        ]),
        scope: SCOPE,
        modelSwitch: {
          prefix: "claude-antigravity--",
          translator: badTranslator,
          translatorArgs: ["--agy"],
          standInFlag: "--stands-in-for",
        },
      },
    },
  });
  return { folder, eventsDir, plain, stopFile, daemon, state: ownStateHome() };
}

async function decodeAll(first: Uint8Array, stream: ReadableStream<Uint8Array>): Promise<PipeEvent[]> {
  const tail = await Array.fromAsync(stream);
  return new TextDecoder()
    .decode(Bun.concatArrayBuffers([first, ...tail]))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function makeRunDeps(
  fixture: SwitchFixture,
  shouldReject = true,
): {
  readonly seen: ReturnType<typeof asDesktop>["seen"];
  readonly host: ReturnType<typeof hostDeps>["host"];
  readonly seenPids: number[];
  readonly runDeps: ReturnType<typeof hostDeps>["deps"];
} {
  const env = {
    ...CALLER_ENV,
    ...Object.fromEntries([
      ["PATH", "/usr/bin:/bin"],
      ["XDG_STATE_HOME", fixture.state.folder],
    ]),
  };
  const { host, deps } = hostDeps(env);
  const seenPids: number[] = [];
  const scopedDeps = {
    ...deps,
    pathLease: pipeHost().pathLease,
    cwd: fixture.folder,
    resolve: (command: string): string | undefined => command,
    membershipOf: (_scope: string, pid: number): "inside" | "outside" => {
      if (!seenPids.includes(pid)) {
        seenPids.push(pid);
      }
      // Only the second spawn (the bad translator) fails to enter the scope.
      if (shouldReject && seenPids.indexOf(pid) === 1) {
        return "outside";
      }
      return "inside";
    },
  };
  const desktop = asDesktop(scopedDeps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
  return { host, seenPids, runDeps: desktop.deps, seen: desktop.seen };
}

async function stopAndClean(
  fixture: SwitchFixture,
  state: {
    readonly subscriber: Bun.Subprocess<"ignore", "pipe", "ignore"> | undefined;
    readonly running: Promise<number>;
    readonly seenPids: readonly number[];
  },
): Promise<void> {
  await Bun.write(fixture.stopFile, "");
  for (const pid of state.seenPids) {
    Bun.spawnSync(["/bin/sh", "-c", 'kill -TERM "$1" 2>/dev/null || :', "--", String(pid)]);
  }
  state.subscriber?.kill();
  await Promise.allSettled([state.running, state.subscriber?.exited ?? Promise.resolve(0)]);
  fixture.daemon.end();
  runShell('rm -rf "$1"', fixture.folder);
  fixture.state.remove();
}

test("failed owner publication at acceptance ends the session and settles queued input", async () => {
  const fixture = await createSwitchFixture();
  const { host, seenPids, runDeps, seen } = makeRunDeps(fixture, false);
  const success = '{"type":"control_response","response":{"subtype":"success","request_id":"r1"}}';
  await writeScript(
    `${fixture.folder}/bad.sh`,
    // A clean EOF can win the race with SIGTERM. Force that outcome so the
    // launcher's failed ownership handoff cannot hide behind a signal exit.
    `trap '' TERM\nread -r init\nread -r switch\nprintf '%s\\n' '${success}'\nexec /bin/cat`,
  );
  const argv = [
    "--stream-v2",
    fixture.eventsDir,
    "--root",
    fixture.daemon.root,
    "--name",
    SEAT,
    "--group",
    GROUP,
    "--",
    fixture.plain,
    ...PLAIN_ARGS,
  ];
  const running = runPipe(argv, runDeps);
  try {
    await until(() => fixture.daemon.reports().length === 1 && seenPids.length === 1, "first child started");
    runShell('mv "$1/owner.token" "$1/previous" && mkdir "$1/owner.token"', fixture.eventsDir);
    const queued = '{"type":"user","uuid":"held","message":{"role":"user","content":"pending"}}';
    host.send(`${INITIALIZE}\n${SET_TRANSLATOR}\n${queued}\n`);
    await until(
      () => seen().some((line) => line.includes('"user_message_uuid":"held"')),
      "held input settled",
    );
    expect(await running).not.toBe(0);
    expect(launchJournal(fixture.eventsDir).load()?.value.status).toBe("exited");
    expect(boundIdentity(fixture.eventsDir)).toMatchObject({ child: SECOND_CHILD, driverGeneration: 1 });
    expect(seen().filter((line) => line.includes('"user_message_uuid":"held"'))).toEqual([
      expect.stringContaining('"is_error":true'),
    ]);
    expect(seenPids).toHaveLength(SECOND_CHILD);
  } finally {
    await stopAndClean(fixture, { subscriber: undefined, running, seenPids });
  }
});

test("a replacement rejected before entering its scope marks its unread stdout incomplete and rolls back", async () => {
  const fixture = await createSwitchFixture();
  const { host, seenPids, runDeps } = makeRunDeps(fixture);
  const argv = [
    "--events",
    fixture.eventsDir,
    "--root",
    fixture.daemon.root,
    "--name",
    SEAT,
    "--group",
    GROUP,
    "--",
    fixture.plain,
    ...PLAIN_ARGS,
  ];
  let subscriber: Bun.Subprocess<"ignore", "pipe", "ignore"> | undefined;
  const running = runPipe(argv, runDeps);
  try {
    await until(() => fixture.daemon.reports().length === 1 && seenPids.length === 1, "first child started");
    const subEnv: Record<string, string> = Object.fromEntries([["PATH", "/usr/bin:/bin"]]);
    subscriber = Bun.spawn([process.execPath, ENTRY, "--subscribe", fixture.eventsDir], {
      env: subEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const first = await firstChunk(subscriber.stdout);
    const collected = decodeAll(first, subscriber.stdout);
    host.send(`${INITIALIZE}\n${SET_TRANSLATOR}\n`);
    await until(() => seenPids.length === THIRD_CHILD, "rolled back to third process");
    await Bun.write(fixture.stopFile, "");
    expect(await running).toBe(0);
    const events = await collected;
    expect(await subscriber.exited).toBe(2);
    expect(events.filter((event) => "child" in event && event.child === SECOND_CHILD)).toMatchObject([
      { kind: "started", child: SECOND_CHILD },
      { kind: "incomplete", child: SECOND_CHILD, stream: "stdout" },
      { kind: "exited", child: SECOND_CHILD, code: REJECTED_EXIT },
    ]);
    expect(events.at(-1)).toMatchObject({ kind: "closed", code: 0 });
  } finally {
    await stopAndClean(fixture, { subscriber, running, seenPids });
  }
});
