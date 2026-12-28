import { connectToDaemon } from "@seatd/client/fleet-connection";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { daemonAddress } from "./daemon-address.adapter.ts";
import { checkTime, type Limit } from "./endpoint-wait.adapter.ts";
import { EndpointDeadlineError } from "./late-cleanup.policy.ts";

type Operation<T> = (client: SeatdClient) => Promise<T>;

async function connected<T>(root: string, run: Operation<T>, limit?: Limit): Promise<T> {
  let deadlineMs: number | undefined;
  if (limit) {
    checkTime(limit);
    deadlineMs = performance.now() + (limit.deadline - Date.now());
  }
  const link = await connectToDaemon({
    rootFlag: root,
    socketPath: daemonAddress(root),
    env: {},
    deadlineMs,
  });
  if (!link.ok) {
    throw new Error("workflow daemon connection unavailable");
  }
  try {
    // A handshake can complete after the caller stopped waiting. Never send a late mutation.
    if (limit) {
      checkTime(limit);
    }
    return await run(link.value);
  } finally {
    link.value.close();
  }
}

const MAX_DELAY = 2_147_483_647;

async function withDaemon<T>(root: string, run: Operation<T>, limit?: Limit): Promise<T> {
  if (!limit) {
    return await connected(root, run);
  }
  checkTime(limit);
  const stop = Promise.withResolvers<never>();
  const abort = (): void => stop.reject(limit.signal.reason);
  const remaining = limit.deadline - Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (remaining <= MAX_DELAY) {
    timer = setTimeout(() => stop.reject(new EndpointDeadlineError()), remaining);
  }
  const bounded = (client: SeatdClient): Promise<T> => Promise.race([run(client), stop.promise]);
  limit.signal.addEventListener("abort", abort);
  try {
    const result = await Promise.race([connected(root, bounded, limit), stop.promise]);
    checkTime(limit);
    return result;
  } finally {
    clearTimeout(timer);
    limit.signal.removeEventListener("abort", abort);
  }
}

export { withDaemon };
