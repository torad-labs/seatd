import type { SeatdClient } from "@seatd/client/seatd-client";
import { readSeatInfoResult } from "@seatd/protocol/verb-seat-info";
import type { Endpoint } from "@seatd/workflow/reactions";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { bareActionName } from "./endpoint-evidence.policy.ts";
import { checkTime, type Limit } from "./endpoint-wait.adapter.ts";
import type { TerminalLive } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";
import { executeTerminalAction } from "./terminal-actions.adapter.ts";
import { digest } from "./values.policy.ts";

interface TerminalSpec {
  readonly run: string;
  readonly capId: string;
  readonly key: string;
  readonly endpoint: Endpoint;
  readonly deadline: number;
}

const SEAT_LENGTH = 16;
const RECONNECT_POLL_MS = 100;
const READ_ONLY_TERMINAL_VERBS = new Set<string>(["readScreen", "inspect", "status", "waitExit", "result"]);

function seatNameOf(key: string, capId: string): string {
  const hash = digest([key, capId]).slice(0, SEAT_LENGTH);
  return `term-${hash}`.slice(0, SEAT_LENGTH);
}

async function withRetryDaemon<T>(
  root: string,
  operation: (client: SeatdClient) => Promise<T>,
  limit: Limit,
): Promise<T> {
  async function attempt(): Promise<T> {
    checkTime(limit);
    try {
      return await withDaemon(root, operation, limit);
    } catch (error) {
      if (limit.signal.aborted || Date.now() >= limit.deadline) {
        throw error;
      }
      let message = String(error);
      if (error instanceof Error) {
        ({ message } = error);
      }
      if (!message.includes("daemon connection unavailable")) {
        throw error;
      }
      await Bun.sleep(Math.min(RECONNECT_POLL_MS, Math.max(1, limit.deadline - Date.now())));
      return await attempt();
    }
  }
  return await attempt();
}

async function openTerminalEndpoint(
  root: string,
  spec: TerminalSpec,
  options: { readonly signal: AbortSignal; readonly existing?: TerminalLive },
): Promise<TerminalLive> {
  const limit: Limit = { deadline: spec.deadline, signal: options.signal };
  const seat = options.existing?.seat ?? seatNameOf(spec.key, spec.capId);
  const { template } = spec.endpoint;

  return await withRetryDaemon(
    root,
    async (client) => {
      const alive = await client.alive(seat);
      if (alive.ok && alive.value.isAlive) {
        const seatDetails = await client.call("seatInfo", { args: { seat }, read: readSeatInfoResult });
        let fallbackEpisode = "seat_1";
        if (seatDetails.ok) {
          fallbackEpisode = `seat_${seatDetails.value.pid ?? 1}`;
        }
        const episode = options.existing?.episode ?? fallbackEpisode;
        const binding: Binding = options.existing?.binding ?? {
          launch: spec.key,
          realm: { run: spec.run, id: spec.capId, revision: 1 },
          child: seat,
          generation: 1,
        };
        return { kind: "terminal", seat, episode, binding, cwd: template.cwd };
      }

      const [provider = "/bin/sh", ...extraArgs] = template.argv;
      const spawned = await client.spawn({
        seat,
        provider,
        argv: template.argv,
        ...(extraArgs.length > 0 && { extraArgs }),
        workDir: template.cwd,
        kind: "worker",
        isEphemeral: false,
        labels: { workflowRun: spec.run, capability: spec.capId },
      });
      if (!spawned.ok) {
        throw new Error(`Terminal spawn failed for ${spec.capId}: ${spawned.error.kind}`);
      }
      const episode = `seat_${spawned.value.pid}`;
      const binding: Binding = {
        launch: spec.key,
        realm: { run: spec.run, id: spec.capId, revision: 1 },
        child: seat,
        generation: 1,
      };
      return { kind: "terminal", seat, episode, binding, cwd: template.cwd };
    },
    limit,
  );
}

async function lookupExitedTerminal(
  root: string,
  live: TerminalLive,
  options: { readonly request: Request; readonly limit: Limit },
): Promise<Receipt | undefined> {
  const { request, limit } = options;
  const seatResult = await withRetryDaemon(root, (client) => client.result({ seat: live.seat }), limit);
  if (!(seatResult.ok && seatResult.value.state === "exited")) {
    return undefined;
  }
  let exitOutcome = "check.failed";
  if (seatResult.value.end?.exitCode === 0) {
    exitOutcome = "check.passed";
  }
  return {
    request,
    application: `terminal:${live.seat}:exited`,
    outcome: exitOutcome,
    fields: {
      seat: live.seat,
      state: "exited",
      ...(seatResult.value.end?.exitCode !== undefined && { exitCode: seatResult.value.end.exitCode }),
    },
    ...(request.ticket && { served: request.ticket.revision }),
  };
}

function terminalChecker(
  root: string,
  spec: TerminalSpec,
  options: { readonly live: TerminalLive; readonly signal: AbortSignal },
): Checker {
  const { live, signal } = options;
  const limit: Limit = { deadline: spec.deadline, signal };
  const receipts = new Map<string, Receipt>();

  return {
    current(): Binding | undefined {
      if (signal.aborted) {
        return undefined;
      }
      return live.binding;
    },
    async send(request: Request): Promise<Receipt | undefined> {
      const existing = receipts.get(request.operation);
      if (existing !== undefined) {
        return existing;
      }
      const receipt = await withRetryDaemon(
        root,
        (client) => executeTerminalAction(client, live, { request, limit }),
        limit,
      );
      receipts.set(request.operation, receipt);
      return receipt;
    },
    async lookup(request: Request): Promise<Receipt | undefined> {
      const existing = receipts.get(request.operation);
      if (existing !== undefined) {
        return existing;
      }
      const alive = await withRetryDaemon(root, (client) => client.alive(live.seat), limit);
      if (alive.ok && alive.value.isAlive) {
        if (!READ_ONLY_TERMINAL_VERBS.has(bareActionName(request.action))) {
          return undefined;
        }
        const receipt = await withRetryDaemon(
          root,
          (client) => executeTerminalAction(client, live, { request, limit }),
          limit,
        );
        receipts.set(request.operation, receipt);
        return receipt;
      }
      const exited = await lookupExitedTerminal(root, live, { request, limit });
      if (exited !== undefined) {
        receipts.set(request.operation, exited);
      }
      return exited;
    },
  };
}

async function retireTerminalEndpoint(
  root: string,
  live: TerminalLive,
  options: { readonly cleanupMs: number; readonly signal: AbortSignal },
): Promise<void> {
  const limit: Limit = { deadline: Date.now() + options.cleanupMs, signal: options.signal };
  await withRetryDaemon(
    root,
    async (client) => {
      const alive = await client.alive(live.seat);
      if (alive.ok && alive.value.isAlive) {
        const killed = await client.kill(live.seat);
        if (!killed.ok) {
          throw new Error(`Terminal kill failed for ${live.seat}: ${killed.error.kind}`);
        }
      }
    },
    limit,
  );
}

export type { TerminalSpec };
export { openTerminalEndpoint, retireTerminalEndpoint, seatNameOf, terminalChecker };
