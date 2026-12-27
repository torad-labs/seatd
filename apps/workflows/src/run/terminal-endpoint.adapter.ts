import type { SeatdClient } from "@seatd/client/seatd-client";
import type { Endpoint } from "@seatd/program/reactions";
import { readSeatInfoResult } from "@seatd/protocol/verb-seat-info";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { declaredReceipt } from "./endpoint-driver.policy.ts";
import { bareActionName } from "./endpoint-evidence.policy.ts";
import { checkTime, type Limit } from "./endpoint-wait.adapter.ts";
import type { TerminalLive } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";
import { executeTerminalAction, waitForTerminalExit } from "./terminal-actions.adapter.ts";
import { stopTerminal } from "./terminal-stop.adapter.ts";
import { digest } from "./values.policy.ts";

interface TerminalSpec {
  readonly seat?: string;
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

async function verifyEpisode(
  client: SeatdClient,
  { seat, episode, key }: { seat: string; episode: string; key: string },
  existing: TerminalLive | undefined,
): Promise<void> {
  const details = await client.call("seatInfo", { args: { seat }, read: readSeatInfoResult });
  if (existing) {
    if (existing.episode === episode) {
      return;
    }
  } else if (details.ok && details.value.tags?.launch === key) {
    return;
  }
  throw new Error("Terminal launch identity changed");
}

async function openTerminalEndpoint(
  root: string,
  spec: TerminalSpec,
  options: { readonly signal: AbortSignal; readonly existing?: TerminalLive },
): Promise<TerminalLive> {
  const limit: Limit = { deadline: spec.deadline, signal: options.signal };
  const seat = options.existing?.seat ?? spec.seat ?? seatNameOf(spec.key, spec.capId);
  const { template } = spec.endpoint;

  return await withRetryDaemon(
    root,
    async (client) => {
      const binding: Binding = {
        launch: spec.key,
        realm: { run: spec.run, id: spec.capId, revision: 1 },
        child: seat,
        generation: 1,
      };
      const current = await client.result({ seat });
      if (current.ok && current.value.episode !== undefined) {
        const { episode } = current.value;
        await verifyEpisode(client, { seat, episode, key: spec.key }, options.existing);
        return { kind: "terminal", seat, episode, binding, cwd: template.cwd };
      }
      if (options.existing) {
        throw new Error("Terminal episode unavailable");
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
        episodeLabel: digest([spec.key, spec.capId]),
        tags: { launch: spec.key },
        labels: { workflowRun: spec.run, capability: spec.capId },
      });
      if (!spawned.ok) {
        throw new Error(`Terminal spawn failed for ${spec.capId}: ${spawned.error.kind}`);
      }
      const { episode } = spawned.value;
      if (episode === undefined) {
        throw new Error("Missing terminal launch episode");
      }
      return { kind: "terminal", seat, episode, binding, cwd: template.cwd };
    },
    limit,
  );
}

function terminalChecker(
  root: string,
  spec: TerminalSpec,
  options: { readonly live: TerminalLive; readonly signal: AbortSignal },
): Checker {
  const { live, signal } = options;
  const limit: Limit = { deadline: spec.deadline, signal };
  const receipts = new Map<string, Receipt>();

  async function dispatch(request: Request, isLookup: boolean): Promise<Receipt | undefined> {
    const bare = bareActionName(request.action);
    if (
      request.run !== spec.run ||
      JSON.stringify(request.binding) !== JSON.stringify(live.binding) ||
      !(spec.endpoint.actions.includes(bare) || spec.endpoint.actions.includes(request.action))
    ) {
      throw new Error("Wrong terminal request");
    }
    const prior = receipts.get(request.operation);
    if (prior !== undefined) {
      if (JSON.stringify(prior.request) !== JSON.stringify(request)) {
        throw new Error("Conflicting terminal operation");
      }
      return prior;
    }
    if (isLookup && !READ_ONLY_TERMINAL_VERBS.has(bare)) {
      return undefined;
    }
    const receipt = await withRetryDaemon(
      root,
      async (client) => {
        const current = await client.result({ seat: live.seat });
        if (!current.ok || current.value.episode !== live.episode) {
          throw new Error("Terminal episode changed");
        }
        return executeTerminalAction(client, live, { request, limit });
      },
      limit,
    );
    const mapped = declaredReceipt(spec.endpoint, receipt);
    receipts.set(request.operation, mapped);
    return mapped;
  }

  return {
    current(): Binding | undefined {
      if (signal.aborted) {
        return undefined;
      }
      return live.binding;
    },
    async send(request: Request): Promise<Receipt | undefined> {
      return await dispatch(request, false);
    },
    async lookup(request: Request): Promise<Receipt | undefined> {
      return await dispatch(request, true);
    },
  };
}

/** A recorded exit and the holder dropping the seat are separate events during daemon reconciliation.
 * Wait only for this episode. A replacement on the same name belongs to someone else. */
async function awaitTerminalRelease(client: SeatdClient, live: TerminalLive, limit: Limit): Promise<void> {
  checkTime(limit);
  const alive = await client.alive(live.seat);
  if (!alive.ok) {
    throw new Error(`Terminal liveness check failed for ${live.seat}: ${alive.error.kind}`);
  }
  if (!alive.value.isAlive) {
    return;
  }
  const current = await client.result({ seat: live.seat });
  if (!current.ok) {
    throw new Error(`Terminal lookup failed for ${live.seat}: ${current.error.kind}`);
  }
  if (current.value.episode !== live.episode) {
    return;
  }
  await Bun.sleep(Math.min(RECONNECT_POLL_MS, Math.max(1, limit.deadline - Date.now())));
  await awaitTerminalRelease(client, live, limit);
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
      if (await stopTerminal(client, live)) {
        await waitForTerminalExit(client, live, limit);
      }
      await awaitTerminalRelease(client, live, limit);
    },
    limit,
  );
}

export type { TerminalSpec };
export { openTerminalEndpoint, retireTerminalEndpoint, seatNameOf, terminalChecker };
