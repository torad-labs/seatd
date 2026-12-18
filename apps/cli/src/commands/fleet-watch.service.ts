import type { ClientFailure } from "@seatd/client/client-failure";
import { CLI_VARIABLE } from "@seatd/client/fleet-root";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import { FLEET_CAPABILITY, readFleetReply } from "@seatd/protocol/fleet";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { err, malformed, ok, type ParseResult, type Result } from "@seatd/protocol/protocol-result";
import { readVariable } from "@seatd/protocol/variable-names";
import { createTtyAdapter } from "../adapters/tty/tty.adapter.ts";
import type { Environment, Output, OutWrite } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { connectToDaemon } from "../cli/fleet-connection.adapter.ts";
import { type Printable, printOut, reportFailure } from "../cli/report.service.ts";
import { plainText } from "../style/paint.policy.ts";
import { fleetLines } from "../views/fleet-view.policy.ts";
import { MIN_REFRESH_MS, paceOf } from "./fleet-watch-pace.policy.ts";
import { SYSTEM_WAIT_CLOCK, type WaitClock } from "./wait-wake.service.ts";

const WATCH_MS = 25_000;
const HOST_ROTATION_MS = 60_000;

type Reply = Extract<ReturnType<typeof readFleetReply>, { ok: true }>["value"];
type Snapshot = Extract<Reply, { cursor: string }>;

// Pin the root placed for the first connection, including --root and client.json. A running
// watch must not follow a later config change to another fleet with the old fleet's credentials.
type WatchContext = CommandContext & { readonly root: string };

interface Watch {
  readonly context: WatchContext;
  readonly clock: WaitClock;
  readonly isSeat: boolean;
  client: SeatdClient | undefined;
  after: string | undefined;
  lostAt: number | undefined;
  delayMs: number;
  isEnded: boolean;
  /** Ends the wait the watch is in, so none outlives it. */
  stopWaiting: (() => void) | undefined;
}

function writeLine(output: Output, line: Printable): Promise<OutWrite> {
  if (typeof line !== "string" && output.writeOutLine !== undefined) {
    return output.writeOutLine(line);
  }
  if (output.writeOut === undefined) {
    printOut(output, line);
    return Promise.resolve("written");
  }
  if (typeof line === "string") {
    return output.writeOut(line);
  }
  return output.writeOut(plainText(line));
}

// Yield one write at a time. A slow reader holds back both the rest of the frame and the next watch.
function* writes(
  { report, root }: WatchContext,
  snapshot: Snapshot,
): Generator<Promise<OutWrite>, void, void> {
  if (report.isJson) {
    yield writeLine(report.output, JSON.stringify({ ok: true, command: report.command, result: snapshot }));
    return;
  }
  for (const line of fleetLines(snapshot, { root, now: Date.now(), isAttention: false })) {
    yield writeLine(report.output, line);
  }
}

function isSnapshot(reply: Reply): reply is Snapshot {
  return typeof reply.cursor === "string";
}

function readSnapshot(result: JsonValue): ParseResult<Snapshot> {
  const reply = readFleetReply(result);
  if (!reply.ok) {
    return reply;
  }
  if (!isSnapshot(reply.value)) {
    return malformed("expected a fleet snapshot");
  }
  return ok(reply.value);
}

async function show(watch: Watch, snapshot: Snapshot): Promise<typeof EXIT_CODE.ok | undefined> {
  for await (const written of writes(watch.context, snapshot)) {
    if (watch.isEnded || written === "closed") {
      return EXIT_CODE.ok;
    }
  }
  // Even on isReset the reply already holds the whole new view. A second snapshot here
  // would skip the changes between the reset's boundary and that second read.
  watch.after = snapshot.cursor;
  return undefined;
}

function canResume(failure: ClientFailure): boolean {
  if (failure.kind === "closed" || failure.kind === "transport") {
    return true;
  }
  return (
    failure.kind === "refused" &&
    failure.error === ERROR_CODE.backendDenied &&
    failure.reason === REFUSAL_REASON.quiesced
  );
}

function isUnavailable(watch: Watch, failure: CliFailure): boolean {
  if (failure.error === "UNREACHABLE") {
    return true;
  }
  // The new daemon can take its socket before it has published this run's host token.
  if (watch.isSeat || watch.lostAt === undefined || watch.clock.now() - watch.lostAt >= HOST_ROTATION_MS) {
    return false;
  }
  return (
    failure.error === "NO_TOKEN" ||
    (failure.error === ERROR_CODE.principalDenied && failure.reason === REFUSAL_REASON.invalidToken)
  );
}

function hasSeatVariable(env: Environment): boolean {
  const { current, former } = CLI_VARIABLE.seatToken;
  return [current, ...former].some((name) => env[name] !== undefined);
}

// Read credentials anew, but never turn an absent or emptied seat credential into a host connection.
function canReconnect(env: Environment, isSeat: boolean): boolean {
  const attach = readVariable(env, CLI_VARIABLE.attachToken);
  const { current, former } = CLI_VARIABLE.seatToken;
  return (
    attach.ok &&
    attach.value === undefined &&
    hasSeatVariable(env) === isSeat &&
    ![current, ...former].some((name) => env[name]?.trim() === "")
  );
}

async function connection(watch: Watch): Promise<Result<SeatdClient, CliFailure>> {
  if (watch.client !== undefined) {
    return ok(watch.client);
  }
  const { root, environment } = watch.context;
  const env = { ...environment.env };
  if (!canReconnect(env, watch.isSeat)) {
    return err({
      error: ERROR_CODE.principalDenied,
      reason: "cannot resume fleet watch with different credential sources",
      exitCode: EXIT_CODE.refused,
    });
  }
  return await connectToDaemon({ env, rootFlag: root });
}

function request(after: string | undefined): JsonObject {
  if (after === undefined) {
    return { action: "snapshot" };
  }
  return { action: "watch", after, timeoutMs: WATCH_MS };
}

function interrupted(watch: Watch, failure: ClientFailure): number | undefined {
  const { report } = watch.context;
  if (!canResume(failure)) {
    return reportFailure(report, { failure: failureOf(failure) });
  }
  watch.client?.close();
  watch.client = undefined;
  if (watch.lostAt === undefined) {
    watch.lostAt = watch.clock.now();
    report.output.err("seatd fleet: connection lost; reconnecting");
  }
  return undefined;
}

async function poll(watch: Watch): Promise<number | undefined> {
  const { report } = watch.context;
  const connected = await connection(watch);
  if (!connected.ok) {
    if (watch.isEnded || isUnavailable(watch, connected.error)) {
      return undefined;
    }
    return reportFailure(report, { failure: connected.error });
  }
  const client = connected.value;
  if (watch.isEnded) {
    client.close();
    return EXIT_CODE.ok;
  }
  watch.client = client;
  return await readFrame(watch, client);
}

async function readFrame(watch: Watch, client: SeatdClient): Promise<number | undefined> {
  const { report } = watch.context;
  if (!client.hasCapability(FLEET_CAPABILITY)) {
    return reportFailure(report, {
      failure: {
        error: ERROR_CODE.backendDenied,
        reason: "daemon does not offer fleet-v1",
        exitCode: EXIT_CODE.refused,
      },
    });
  }
  const outcome = await client.call("fleet", { args: request(watch.after), read: readSnapshot });
  if (watch.isEnded) {
    return EXIT_CODE.ok;
  }
  if (!outcome.ok) {
    return interrupted(watch, outcome.error);
  }
  watch.lostAt = undefined;
  watch.delayMs = MIN_REFRESH_MS;
  return await show(watch, outcome.value);
}

/** What ends a watch: the exit code it is given, or the failure that stopped it. */
type Ending = PromiseWithResolvers<number>;

/**
 * Reads the fleet once, then waits as the pace says and reads again, until the watch ends: one outstanding read or wait
 * at a time, so no chain of pending promises grows with the life of the watch.
 */
function readThenWait(watch: Watch, end: Ending): void {
  if (watch.isEnded) {
    return;
  }
  const started = watch.clock.now();
  void poll(watch).then(
    (code: number | undefined): void => waitThenRead(watch, { end, code, started }),
    end.reject,
  );
}

function waitThenRead(
  watch: Watch,
  read: { readonly end: Ending; readonly code: number | undefined; readonly started: number },
): void {
  if (watch.isEnded) {
    return;
  }
  if (read.code !== undefined) {
    read.end.resolve(read.code);
    return;
  }
  const pace = paceOf({
    connection: watch.client,
    elapsedMs: watch.clock.now() - read.started,
    reconnectMs: watch.delayMs,
  });
  watch.delayMs = pace.reconnectMs;
  const waiting = watch.clock.sleep(pace.waitMs);
  watch.stopWaiting = waiting.cancel;
  void waiting.done.then((): void => readThenWait(watch, read.end), read.end.reject);
}

/**
 * Follows the fleet until a refusal or a detach ends it. The clock is the edge its waits go through: a test brings
 * its own, and the command runs on the system's.
 */
export async function followFleet(
  after: string | undefined,
  context: WatchContext,
  edges: { readonly clock: WaitClock } = { clock: SYSTEM_WAIT_CLOCK },
): Promise<number> {
  const watch: Watch = {
    context,
    clock: edges.clock,
    after,
    isSeat: hasSeatVariable(context.environment.env),
    client: context.client,
    lostAt: undefined,
    delayMs: MIN_REFRESH_MS,
    isEnded: false,
    stopWaiting: undefined,
  };
  const end = Promise.withResolvers<number>();
  const dispose = createTtyAdapter().onDetachSignal(() => end.resolve(EXIT_CODE.ok));
  try {
    readThenWait(watch, end);
    return await end.promise;
  } finally {
    watch.isEnded = true;
    dispose();
    watch.stopWaiting?.();
    watch.client?.close();
  }
}
