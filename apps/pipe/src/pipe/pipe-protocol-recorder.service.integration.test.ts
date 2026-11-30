import { describe, expect, test } from "bun:test";
import type { RecordedProtocolLine } from "@seatd/protocol/pipe-recording";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { hostDeps } from "./_pipe-host.ts";
import { argvFor, CALLER_ENV, inScene, PROGRAM, PROGRAM_ARGS, SCOPE, SEAT, until } from "./_pipe-scene.ts";
import { parseRecordedCorpus } from "./pipe-protocol-corpus.policy.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * Integration tests for `seatd-pipe --record <dir>`: proves that recording is off by default, preserves
 * identical byte ordering on stdin and stdout when enabled, and writes per-seat NDJSON records carrying
 * timestamp, direction, seat name, Desktop host session id, and CLI session id.
 */

const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const CLI_SESSION = "99999999-aaaa-bbbb-cccc-dddddddddddd";
const CLOCK_START_MS = 1_764_000_000_000;
const CLOCK_STEP_MS = 10;
const CHUNK_SPLIT_AT = 24;
const EXPECTED_RECORDED_LINES = 4;

interface CapturedEntry {
  readonly filePath: string;
  readonly line: RecordedProtocolLine;
}

function recordCollector(): {
  readonly entries: CapturedEntry[];
  appendRecordLine(filePath: string, text: string): void;
  now(): number;
} {
  let clock: number = CLOCK_START_MS;
  const entries: CapturedEntry[] = [];
  return {
    entries,
    appendRecordLine: (filePath: string, text: string): void => {
      for (const parsed of parseRecordedCorpus(text)) {
        entries.push({ filePath, line: parsed });
      }
    },
    now: (): number => {
      const current = clock;
      clock += CLOCK_STEP_MS;
      return current;
    },
  };
}

function recordingArgv(
  root: string,
  recordDir: string,
  extraArgs: readonly string[] = [],
): readonly string[] {
  return [
    "--root",
    root,
    "--name",
    SEAT,
    "--record",
    recordDir,
    "--",
    PROGRAM,
    ...PROGRAM_ARGS,
    ...extraArgs,
  ];
}

async function runDesktopTeeCapture(collector: ReturnType<typeof recordCollector>): Promise<{
  readonly childInput: string;
  readonly desktopOutput: readonly string[];
  readonly exitCode: number;
  readonly initReq: string;
  readonly initRes: string;
  readonly userTurn: string;
  readonly resultLine: string;
}> {
  const initReq = '{"type":"control_request","request_id":"r1","request":{"subtype":"initialize"}}';
  const initRes =
    '{"type":"control_response","response":{"subtype":"success","request_id":"r1","response":{}}}';
  const userTurn = '{"type":"user","message":{"role":"user","content":"ping"}}';
  const resultLine = `{"type":"result","subtype":"success","is_error":false,"session_id":"${CLI_SESSION}"}`;
  let childInput = "";
  let desktopOutput: readonly string[] = [];
  let exitCode = -1;

  await inScene({}, async ({ daemon, host, deps }) => {
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    const runDeps = { ...desktop.deps, appendRecordLine: collector.appendRecordLine, now: collector.now };
    host.onStart((proc) => proc.moveTo(SCOPE));
    const running = runPipe(
      recordingArgv(daemon.root, "/tmp/proto-rec", [`--resume=${CLI_SESSION}`]),
      runDeps,
    );
    await until(() => daemon.reports().length === 1, "start reported");
    const [child] = host.started;

    host.send(initReq.slice(0, CHUNK_SPLIT_AT));
    host.send(`${initReq.slice(CHUNK_SPLIT_AT)}\n`);
    await until(() => child?.read?.join("") === `${initReq}\n`, "child read initialize");
    child?.say(initRes);
    await until(() => desktop.seen().length === 1, "desktop read init response");
    host.send(`${userTurn}\n`);
    await until(() => child?.read?.join("") === `${initReq}\n${userTurn}\n`, "child read user turn");
    child?.say(resultLine);
    await until(() => desktop.seen().length === 2, "desktop read result");

    host.close();
    child?.end({ code: 0, signal: undefined });
    exitCode = await running;
    childInput = child?.read?.join("") ?? "";
    desktopOutput = desktop.seen();
  });

  return { childInput, desktopOutput, exitCode, initReq, initRes, userTurn, resultLine };
}

describe("seatd-pipe protocol recorder default behavior", () => {
  test("stays off by default and writes zero recording lines when --record is omitted", async () => {
    const collector = recordCollector();
    await inScene({}, async ({ daemon, host, deps }) => {
      const desktop = asDesktop(deps, {
        session: DESKTOP_SESSION,
        bridge: pipeBindings.process.desktop,
      });
      const runDeps = { ...desktop.deps, appendRecordLine: collector.appendRecordLine, now: collector.now };
      host.onStart((proc) => proc.moveTo(SCOPE));

      const running = runPipe(argvFor(daemon.root), runDeps);
      await until(() => daemon.reports().length === 1, "start reported");
      const [child] = host.started;
      host.send('{"type":"control_request","request_id":"r1","request":{"subtype":"initialize"}}\n');
      child?.say(
        '{"type":"control_response","response":{"subtype":"success","request_id":"r1","response":{}}}',
      );
      await until(() => desktop.seen().length === 1, "desktop received stdout line");
      host.close();
      child?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(collector.entries).toHaveLength(0);
    });
  });
});

describe("seatd-pipe protocol recorder Desktop tee", () => {
  test("tees stdin and stdout per seat without altering relay bytes or order", async () => {
    const collector = recordCollector();
    const run = await runDesktopTeeCapture(collector);

    expect(run.exitCode).toBe(0);
    expect(run.childInput).toBe(`${run.initReq}\n${run.userTurn}\n`);
    expect(run.desktopOutput).toEqual([run.initRes, run.resultLine]);
    expect(collector.entries).toHaveLength(EXPECTED_RECORDED_LINES);
    expect(collector.entries.map((entry) => entry.filePath)).toEqual([
      `/tmp/proto-rec/${SEAT}.jsonl`,
      `/tmp/proto-rec/${SEAT}.jsonl`,
      `/tmp/proto-rec/${SEAT}.jsonl`,
      `/tmp/proto-rec/${SEAT}.jsonl`,
    ]);
    expect(collector.entries.map((entry) => entry.line.dir)).toEqual([
      "app->cli",
      "cli->app",
      "app->cli",
      "cli->app",
    ]);
    for (const entry of collector.entries) {
      expect(entry.line.seat).toBe(SEAT);
      expect(entry.line.hostSession).toBe(DESKTOP_SESSION);
      expect(entry.line.cliSessionId).toBe(CLI_SESSION);
    }
    expect(collector.entries[0]?.line.frame).toEqual(JSON.parse(run.initReq));
    expect(collector.entries[EXPECTED_RECORDED_LINES - 1]?.line.frame).toEqual(JSON.parse(run.resultLine));
  });
});

describe("seatd-pipe protocol recorder plain pipe seats", () => {
  test("relays and records stdout on non-Desktop pipe seats when --record is passed", async () => {
    const collector = recordCollector();
    const stdoutWritten: string[] = [];
    const decoder = new TextDecoder();
    const userLine = '{"type":"user","message":{"role":"user","content":"hello"}}';
    const initLine = '{"type":"system","subtype":"init","session_id":"plain-cli-7"}';

    await inScene(
      {},
      async ({ daemon, host, deps }) => {
        const runDeps = {
          ...deps,
          writeStdout: (bytes: Uint8Array): void => {
            stdoutWritten.push(decoder.decode(bytes, { stream: true }));
          },
          appendRecordLine: collector.appendRecordLine,
          now: collector.now,
        };
        host.onStart((proc) => proc.moveTo(SCOPE));

        const running = runPipe(recordingArgv(daemon.root, "/tmp/plain-rec"), runDeps);
        await until(() => daemon.reports().length === 1, "start reported");
        const [child] = host.started;

        host.send(`${userLine}\n`);
        await until(() => child?.read?.join("") === `${userLine}\n`, "child read user line");
        child?.say(initLine);
        await until(() => stdoutWritten.join("").includes("plain-cli-7"), "stdout forwarded");
        host.close();
        child?.end({ code: 0, signal: undefined });
        expect(await running).toBe(0);
      },
      CALLER_ENV,
    );

    expect(collector.entries.map((entry) => entry.line.dir)).toEqual(["app->cli", "cli->app"]);
    expect(collector.entries[1]?.line.cliSessionId).toBe("plain-cli-7");
    expect(collector.entries[1]?.line.hostSession).toBeUndefined();
  });
});

describe("seatd-pipe protocol recorder offline fallback", () => {
  test("records stdin and stdout when --record is passed and the daemon is unreachable", async () => {
    const collector = recordCollector();
    const stdoutWritten: string[] = [];
    const decoder = new TextDecoder();
    const userLine = '{"type":"user","message":{"role":"user","content":"offline"}}';
    const initLine = '{"type":"system","subtype":"init","session_id":"offline-cli-1"}';
    const { host, deps } = hostDeps(CALLER_ENV);
    const runDeps = {
      ...deps,
      connect: () => Promise.resolve({ ok: false as const, error: "daemon unreachable" }),
      writeStdout: (bytes: Uint8Array): void => {
        stdoutWritten.push(decoder.decode(bytes, { stream: true }));
      },
      appendRecordLine: collector.appendRecordLine,
      now: collector.now,
    };

    const running = runPipe(
      ["--name", "offline-seat", "--record", "/tmp/offline-rec", "--", PROGRAM, ...PROGRAM_ARGS],
      runDeps,
    );
    await until(() => host.started.length === 1, "local recorded child started");
    const [child] = host.started;
    host.send(`${userLine}\n`);
    await until(() => child?.read?.join("") === `${userLine}\n`, "child read offline user line");
    child?.say(initLine);
    host.close();
    child?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);

    expect(stdoutWritten.join("")).toBe(`${initLine}\n`);
    expect(collector.entries.map((entry) => entry.line.dir)).toEqual(["app->cli", "cli->app"]);
    expect(collector.entries[0]?.filePath).toBe("/tmp/offline-rec/offline-seat.jsonl");
    expect(collector.entries[1]?.line.cliSessionId).toBe("offline-cli-1");
  });
});
