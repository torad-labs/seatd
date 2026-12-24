import { expect, test } from "bun:test";
import type { RecordedProtocolLine } from "@seatd/protocol/pipe-recording";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { argvFor, inScene, PROGRAM, PROGRAM_ARGS, SCOPE, SEAT, until } from "./_pipe-scene.ts";
import { checkCorpusContract } from "./pipe-protocol-conformance.policy.ts";
import {
  diffFrameStreams,
  isRecord,
  type ProtocolContract,
  parseProtocolContract,
  parseRecordedCorpus,
  recordField,
  stringField,
} from "./pipe-protocol-corpus.policy.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * Desktop <-> CLI protocol conformance suite for `seatd-pipe`'s relay (32-pipe-seats.md section 7):
 * - validates the checked-in recorded corpus against the 62 host requests, 51 CLI frames, and 14 CLI->app
 *   control requests mapped for Desktop 6.28899.6 / CLI 2.1.330. One of the 51, `system/background_tasks_changed`,
 *   was not in that recording: it was added later, from the frames seatd itself sends Desktop;
 * - replays the recorded corpus verbatim through `seatd-pipe` (recorder off and on) and asserts a clean
 *   zero-diff frame comparison in both directions;
 * - proves unfamiliar future frames and control subtypes pass through untouched while `checkCorpusContract`
 *   flags contract drift and newer CLI versions automatically.
 */

const CONTRACT_PATH = "fixtures/desktop-cli-protocol/protocol-contract.json";
const CORPUS_PATH = "fixtures/desktop-cli-protocol/desktop-session.corpus.jsonl";
const DESKTOP_SESSION = "local_11111111-2222-4333-8444-555555555555";
const CLOCK_START_MS = 1_764_000_000_000;
const CLOCK_TICK_MS = 5;
const EXPECTED_APP_SUBTYPES = 62;
const EXPECTED_CLI_FRAMES = 51;
const EXPECTED_CLI_SUBTYPES = 14;
const EXPECTED_INIT_REQUEST_FIELDS = 32;
const EXPECTED_INIT_RESPONSE_FIELDS = 21;
const EXPECTED_MCP_SERVERS = 13;

const DRIFT_CORPUS = parseRecordedCorpus(
  [
    '{"ts":"2026-11-29T00:00:00.000Z","dir":"app->cli","seat":"desk","frame":{"type":"control_request","request_id":"r-fut-1","request":{"subtype":"future_desktop_request"}}}',
    '{"ts":"2026-11-29T00:00:00.010Z","dir":"cli->app","seat":"desk","frame":{"type":"control_response","response":{"subtype":"success","request_id":"r-fut-1","response":{"claude_code_version":"2.1.331"}}}}',
    '{"ts":"2026-11-29T00:00:00.020Z","dir":"app->cli","seat":"desk","frame":{"type":"future_app_event","payload":{"ok":true}}}',
    '{"ts":"2026-11-29T00:00:00.030Z","dir":"cli->app","seat":"desk","frame":{"type":"system","subtype":"future_notice","claude_code_version":"2.2.0"}}',
    '{"ts":"2026-11-29T00:00:00.040Z","dir":"cli->app","seat":"desk","frame":{"type":"future_cli_frame","detail":"untouched"}}',
    '{"ts":"2026-11-29T00:00:00.050Z","dir":"cli->app","seat":"desk","frame":{"type":"control_request","request_id":"c-fut-1","request":{"subtype":"future_cli_dialog"}}}',
    '{"ts":"2026-11-29T00:00:00.060Z","dir":"app->cli","seat":"desk","frame":{"type":"control_response","response":{"subtype":"success","request_id":"c-fut-1","response":{}}}}',
    '{"ts":"2026-11-29T00:00:00.070Z","dir":"app->cli","seat":"desk","frame":{"type":"control_request","request_id":"r2","request":{"subtype":"brand_new_op"}}}',
    '{"ts":"2026-11-29T00:00:00.080Z","dir":"cli->app","seat":"desk","frame":{"type":"control_request","request_id":"c2","request":{"subtype":"unmapped_cli_ask"}}}',
  ].join("\n"),
);

async function loadContractAndCorpus(): Promise<{
  readonly contract: ProtocolContract;
  readonly corpus: readonly RecordedProtocolLine[];
}> {
  const contract = parseProtocolContract(await Bun.file(CONTRACT_PATH).json());
  const corpus = parseRecordedCorpus(await Bun.file(CORPUS_PATH).text());
  return { contract, corpus };
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function controlSubtypeOf(frame: unknown): string | undefined {
  if (!isPlainRecord(frame) || frame.type !== "control_request") {
    return undefined;
  }
  const { request } = frame;
  if (!isPlainRecord(request) || typeof request.subtype !== "string") {
    return undefined;
  }
  return request.subtype;
}

function parsedLinesOf(lines: readonly string[]): readonly unknown[] {
  return lines.filter((line) => line.length > 0).map((line): unknown => JSON.parse(line));
}

function argvForReplay(root: string, recordDir: string | undefined): readonly string[] {
  if (recordDir === undefined) {
    return argvFor(root);
  }
  return ["--root", root, "--name", SEAT, "--record", recordDir, "--", PROGRAM, ...PROGRAM_ARGS];
}

async function pumpCorpusLines(
  corpus: readonly RecordedProtocolLine[],
  io: {
    sendApp(encoded: string): void;
    sendCli(encoded: string): void;
    appReceivedCount(): number;
    cliReceivedCount(): number;
  },
): Promise<void> {
  let expectedApp = 0;
  let expectedCli = 0;
  for (const entry of corpus) {
    const encoded = JSON.stringify(entry.frame);
    if (entry.dir === "app->cli") {
      expectedApp += 1;
      io.sendApp(`${encoded}\n`);
      const target = expectedApp;
      await until(() => io.appReceivedCount() >= target, `child read frame ${target}`);
    } else {
      expectedCli += 1;
      io.sendCli(encoded);
      const target = expectedCli;
      await until(() => io.cliReceivedCount() >= target, `desktop read frame ${target}`);
    }
  }
}

async function replayThroughPipe(
  corpus: readonly RecordedProtocolLine[],
  options: { readonly recordDir?: string },
): Promise<{
  readonly exitCode: number;
  readonly childFrames: readonly unknown[];
  readonly desktopFrames: readonly unknown[];
  readonly recorded: readonly RecordedProtocolLine[];
}> {
  const rawRecorded: string[] = [];
  let clock: number = CLOCK_START_MS;
  let exitCode = -1;
  let childFrames: readonly unknown[] = [];
  let desktopFrames: readonly unknown[] = [];

  await inScene({}, async ({ daemon, host, deps }) => {
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    const runDeps = {
      ...desktop.deps,
      appendRecordLine: (_path: string, text: string): void => {
        rawRecorded.push(text);
      },
      now: (): number => {
        clock += CLOCK_TICK_MS;
        return clock;
      },
    };
    host.onStart((proc) => proc.moveTo(SCOPE));
    const running = runPipe(argvForReplay(daemon.root, options.recordDir), runDeps);
    await until(() => daemon.reports().length === 1, "start reported");
    const [child] = host.started;

    await pumpCorpusLines(corpus, {
      sendApp: (encoded: string): void => host.send(encoded),
      sendCli: (encoded: string): void => child?.say(encoded),
      appReceivedCount: (): number =>
        (child?.read?.join("") ?? "").split("\n").filter((line) => line.length > 0).length,
      cliReceivedCount: (): number => desktop.seen().length,
    });

    host.close();
    child?.end({ code: 0, signal: undefined });
    exitCode = await running;
    childFrames = parsedLinesOf((child?.read?.join("") ?? "").split("\n"));
    desktopFrames = parsedLinesOf(desktop.seen());
  });

  return { exitCode, childFrames, desktopFrames, recorded: parseRecordedCorpus(rawRecorded.join("")) };
}

function corpusInitResponseOf(corpus: readonly RecordedProtocolLine[]): Readonly<Record<string, unknown>> {
  for (const entry of corpus) {
    if (entry.dir === "cli->app" && isRecord(entry.frame)) {
      const inner = recordField(entry.frame, "response");
      if (stringField(inner, "request_id") === "req-init") {
        return recordField(inner, "response") ?? {};
      }
    }
  }
  return {};
}

test("corpus satisfies the 62/51/14 contract map and covers required lifecycle, live-capture, and CLI->app frames", async () => {
  const { contract, corpus } = await loadContractAndCorpus();
  expect(contract.appToCliControlRequests).toHaveLength(EXPECTED_APP_SUBTYPES);
  expect(contract.cliToAppFrames).toHaveLength(EXPECTED_CLI_FRAMES);
  expect(contract.cliToAppControlRequests).toHaveLength(EXPECTED_CLI_SUBTYPES);
  expect(contract.initializeRequestFields).toHaveLength(EXPECTED_INIT_REQUEST_FIELDS);
  expect(contract.initializeResponseFields).toHaveLength(EXPECTED_INIT_RESPONSE_FIELDS);
  expect(Object.keys(contract.mcpServers)).toHaveLength(EXPECTED_MCP_SERVERS);
  const initResponse = corpusInitResponseOf(corpus);
  expect(contract.initializeResponseFields.every((field) => field in initResponse)).toBe(true);

  const report = checkCorpusContract(corpus, contract);
  expect(report.missingAppResponses).toEqual([]);
  expect(report.missingCliResponses).toEqual([]);
  expect(report.unknownAppSubtypes).toEqual([]);
  expect(report.unknownCliFrames).toEqual([]);
  expect(report.unknownCliSubtypes).toEqual([]);
  expect(report.versionWarnings).toEqual([]);

  for (const subtype of ["initialize", "set_model", "interrupt"]) {
    expect(report.seenAppSubtypes).toContain(subtype);
  }
  // What the corpus holds, which the relay passes on as it came: it says nothing of what a translator sends. That
  // every frame here is sent by `seatd-pipe --agy`, or named with why not, is held in
  // `acp-protocol-conformance.integration.test.ts`.
  for (const frameKey of [
    "system/init",
    "system/session_state_changed",
    "system/ui_invalidate",
    "system/thinking_tokens",
    "command_lifecycle",
    "user",
    "assistant",
    "result",
  ]) {
    expect(report.seenCliFrames).toContain(frameKey);
  }
  for (const subtype of contract.cliToAppControlRequests) {
    expect(report.seenCliSubtypes).toContain(subtype);
  }
});

test("replays the corpus with zero frame diff and delivers all 14 CLI->app controls to host handlers", async () => {
  const { contract, corpus } = await loadContractAndCorpus();
  const expectedApp = corpus.filter((entry) => entry.dir === "app->cli").map((entry) => entry.frame);
  const expectedCli = corpus.filter((entry) => entry.dir === "cli->app").map((entry) => entry.frame);

  const relayOff = await replayThroughPipe(corpus, {});
  expect(relayOff.exitCode).toBe(0);
  expect(diffFrameStreams(expectedApp, relayOff.childFrames)).toEqual([]);
  expect(diffFrameStreams(expectedCli, relayOff.desktopFrames)).toEqual([]);
  expect(relayOff.recorded).toHaveLength(0);

  const relayOn = await replayThroughPipe(corpus, { recordDir: "/tmp/conformance-replay" });
  expect(relayOn.exitCode).toBe(0);
  expect(diffFrameStreams(expectedApp, relayOn.childFrames)).toEqual([]);
  expect(diffFrameStreams(expectedCli, relayOn.desktopFrames)).toEqual([]);

  const reachedHostHandlers = new Set<string>();
  for (const frame of relayOn.desktopFrames) {
    const subtype = controlSubtypeOf(frame);
    if (subtype !== undefined) {
      reachedHostHandlers.add(subtype);
    }
  }
  const sortAlpha = (left: string, right: string): number => left.localeCompare(right);
  expect([...reachedHostHandlers].sort(sortAlpha)).toEqual(
    [...contract.cliToAppControlRequests].sort(sortAlpha),
  );

  const reRecordedReport = checkCorpusContract(relayOn.recorded, contract);
  expect(reRecordedReport.missingAppResponses).toEqual([]);
  expect(reRecordedReport.missingCliResponses).toEqual([]);
  expect(
    diffFrameStreams(
      corpus.map((entry) => ({ dir: entry.dir, frame: entry.frame })),
      relayOn.recorded.map((entry) => ({ dir: entry.dir, frame: entry.frame })),
    ),
  ).toEqual([]);
});

test("relays unfamiliar future frames and subtypes untouched while checkCorpusContract flags contract drift", async () => {
  const contract = parseProtocolContract(await Bun.file(CONTRACT_PATH).json());
  const replayed = await replayThroughPipe(DRIFT_CORPUS, { recordDir: "/tmp/conformance-drift" });
  const expectedApp = DRIFT_CORPUS.filter((entry) => entry.dir === "app->cli").map((entry) => entry.frame);
  const expectedCli = DRIFT_CORPUS.filter((entry) => entry.dir === "cli->app").map((entry) => entry.frame);
  expect(replayed.exitCode).toBe(0);
  expect(diffFrameStreams(expectedApp, replayed.childFrames)).toEqual([]);
  // The relay forwards every frame, then closes both outstanding requests on program exit.
  const onExit = parsedLinesOf([
    '{"type":"control_response","response":{"subtype":"error","request_id":"r2","error":"The program exited before it answered this request."}}',
    '{"type":"control_cancel_request","request_id":"c2"}',
  ]);
  expect(diffFrameStreams([...expectedCli, ...onExit], replayed.desktopFrames)).toEqual([]);

  const pending = checkCorpusContract(DRIFT_CORPUS, contract);
  expect(pending.missingAppResponses).toEqual(["r2:brand_new_op"]);
  expect(pending.missingCliResponses).toEqual(["c2:unmapped_cli_ask"]);

  const report = checkCorpusContract(replayed.recorded, contract);
  expect(report.missingAppResponses).toEqual([]);
  expect(report.missingCliResponses).toEqual([]);
  expect(report.unknownAppSubtypes).toEqual(["future_desktop_request", "brand_new_op"]);
  expect(report.unknownCliFrames).toEqual(["system/future_notice", "future_cli_frame"]);
  expect(report.unknownCliSubtypes).toEqual(["future_cli_dialog", "unmapped_cli_ask"]);
  expect(report.versionWarnings).toEqual([
    `CLI version 2.1.331 is newer than contract baseline ${contract.cliVersion}`,
    `CLI version 2.2.0 is newer than contract baseline ${contract.cliVersion}`,
  ]);
});
