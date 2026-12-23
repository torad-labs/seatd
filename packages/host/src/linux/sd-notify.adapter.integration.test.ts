import { describe, expect, test } from "../_linux-tests.ts";
import { testsOn } from "../_platform-tests.ts";
import { hostServiceContract, type ManagerWorld } from "../host-service.contract.ts";
import type { ManagerMessage, ToldMessage } from "../host-service.memory.ts";
import type { HostService, NotifyFailure } from "../host-service.port.ts";
import type { Result } from "../result.ts";
import { type NotificationSocket, notificationSocket } from "./_notify-socket.ts";
import { createSdNotifyService, type SdNotifyStart } from "./sd-notify.adapter.ts";

/** How often the world reads its receiver, so each message is stamped close to when it arrived. */
const READ_EVERY_MS = 5;
const MICROSECONDS_PER_MILLISECOND = 1000;
const DATAGRAMS: Readonly<Record<string, ManagerMessage>> = {
  "READY=1": "ready",
  "WATCHDOG=1": "heartbeat",
  "STOPPING=1": "stopping",
};
/** The variables systemd sets to run a service under a watchdog, as the world sets them. */
const MANAGER_VARIABLES = ["NOTIFY_SOCKET", "INVOCATION_ID", "WATCHDOG_USEC", "WATCHDOG_PID"];

/**
 * systemd played by a datagram socket of the test's own, which the world ends with it: it starts services with the
 * variables systemd sets.
 */
function systemdWorld(receiver: NotificationSocket): ManagerWorld {
  const received: ToldMessage[] = [];
  const drain = (): void => {
    for (const datagram of receiver.readAll()) {
      const message = DATAGRAMS[datagram];
      if (message === undefined) {
        throw new Error(`unexpected manager notification: ${datagram}`);
      }
      received.push({ message, at: Date.now() });
    }
  };
  const reader = setInterval(drain, READ_EVERY_MS);
  return {
    managed: (watchdogLimitMs?: number): HostService => {
      const pairs: [string, string][] = [
        ["NOTIFY_SOCKET", receiver.path],
        ["INVOCATION_ID", crypto.randomUUID()],
      ];
      if (watchdogLimitMs !== undefined) {
        pairs.push(["WATCHDOG_USEC", String(watchdogLimitMs * MICROSECONDS_PER_MILLISECOND)]);
        pairs.push(["WATCHDOG_PID", String(process.pid)]);
      }
      return createSdNotifyService({ env: Object.fromEntries(pairs), pid: process.pid });
    },
    unmanaged: (): HostService => createSdNotifyService({ env: {}, pid: process.pid }),
    managerVariables: (): readonly string[] => MANAGER_VARIABLES,
    received: (): readonly ToldMessage[] => {
      drain();
      return [...received];
    },
    pass: (ms: number): Promise<void> => Bun.sleep(ms),
    now: (): number => Date.now(),
    end: (): void => {
      clearInterval(reader);
      receiver[Symbol.dispose]();
    },
  };
}

testsOn("linux", () => {
  hostServiceContract("Linux, over sd_notify", () => systemdWorld(notificationSocket()));
});

/** What a watchdog of 9 s beats at: a third of it, in milliseconds (watchdog-limit.test.ts states the parse). */
const BEAT_OF_9_S_WATCHDOG_MS = 3000;
const UNIX_PATH_BYTES = 108;
const SHORT_BUDGET_MS = 50;
const DRAIN_AFTER_MS = 10;
const PID = 42;

/** A variable set to a value, or unset. */
type Variable = readonly [string, string | undefined];

function serviceWith(variables: readonly Variable[], options: Partial<SdNotifyStart> = {}): HostService {
  const env = Object.fromEntries([["NOTIFY_SOCKET", "/run/notify.sock"], ...variables]);
  return createSdNotifyService({ env, pid: PID, ...options });
}

function failureReasonOf(result: Result<void, NotifyFailure>): string {
  if (result.ok) {
    throw new Error("expected a failure, and the result was a success");
  }
  return result.error.reason;
}

/* What only systemd's notifier can get wrong. The limit's own parse is watchdog-limit.test.ts's. */
describe("sd_notify: when a watchdog is armed", () => {
  test("undefined outside systemd, whatever WATCHDOG_USEC says", () => {
    expect(
      serviceWith([
        ["NOTIFY_SOCKET", undefined],
        ["WATCHDOG_USEC", "60000000"],
      ]).watchdogInterval(),
    ).toBeUndefined();
    expect(
      serviceWith([
        ["NOTIFY_SOCKET", "   "],
        ["WATCHDOG_USEC", "60000000"],
      ]).watchdogInterval(),
    ).toBeUndefined();
  });

  test("undefined when WATCHDOG_PID names another pid, defined when absent, blank or this one", () => {
    const nineSeconds: Variable = ["WATCHDOG_USEC", "9000000"];
    for (const watchdogPid of [undefined, "   ", String(PID), `  ${PID}  `]) {
      expect(serviceWith([nineSeconds, ["WATCHDOG_PID", watchdogPid]]).watchdogInterval()).toBe(
        BEAT_OF_9_S_WATCHDOG_MS,
      );
    }
    expect(serviceWith([nineSeconds, ["WATCHDOG_PID", "99"]]).watchdogInterval()).toBeUndefined();
  });
});

describe("sd_notify: what systemd runs", () => {
  test("a service is managed by INVOCATION_ID, and names systemd's variables, these four among them", () => {
    expect(serviceWith([["INVOCATION_ID", "seatd-invocation"]]).isManaged).toBe(true);
    expect(serviceWith([["INVOCATION_ID", "  "]]).isManaged).toBe(false);
    expect(serviceWith([]).isManaged).toBe(false);
    expect(serviceWith([]).ownVariables).toEqual(expect.arrayContaining(MANAGER_VARIABLES));
  });
});

describe("sd_notify: datagrams from this process", () => {
  test("a missing manager reports errno; when it returns retries deliver one READY before the beat and stop", async () => {
    const path = `@seatd-notify-${crypto.randomUUID()}`;
    const service = serviceWith([["NOTIFY_SOCKET", path]]);
    expect(failureReasonOf(await service.ready())).toContain("errno");
    expect(failureReasonOf(await service.ready())).toContain("errno");
    expect(failureReasonOf(await service.heartbeat())).toContain("errno");
    expect(failureReasonOf(await service.stopping())).toContain("errno");

    using receiver = notificationSocket(path);
    expect((await service.ready()).ok).toBe(true);
    expect((await service.ready()).ok).toBe(true);
    expect((await service.heartbeat()).ok).toBe(true);
    expect((await service.stopping()).ok).toBe(true);
    expect(receiver.readAll()).toEqual(["READY=1", "WATCHDOG=1", "STOPPING=1"]);
  });

  test("a full queue is retried without holding up the event loop", async () => {
    using receiver = notificationSocket();
    const service = serviceWith([["NOTIFY_SOCKET", receiver.path]]);
    expect(receiver.fill()).toBeGreaterThan(0);
    const readiness = Promise.all([service.ready(), service.ready()]);
    await Bun.sleep(DRAIN_AFTER_MS);
    expect(receiver.readAll().length).toBeGreaterThan(0);
    const [first, concurrent] = await readiness;
    expect([first.ok, concurrent.ok]).toEqual([true, true]);
    expect((await service.ready()).ok).toBe(true);
    expect(receiver.readAll()).toEqual(["READY=1"]);
    expect(receiver.fill()).toBeGreaterThan(0);
    const sending = service.heartbeat();
    await Bun.sleep(DRAIN_AFTER_MS);
    expect(receiver.readAll().length).toBeGreaterThan(0);
    expect((await sending).ok).toBe(true);
    expect(receiver.readAll()).toEqual(["WATCHDOG=1"]);
  });

  test("a full queue is retried for the budget, and then is a failure that names it", async () => {
    using receiver = notificationSocket();
    receiver.fill();
    const service = serviceWith([["NOTIFY_SOCKET", receiver.path]], {
      notificationTimeoutMs: SHORT_BUDGET_MS,
    });
    expect(failureReasonOf(await service.heartbeat())).toContain(`budget ${SHORT_BUDGET_MS} ms`);
    receiver.readAll();
    expect((await service.heartbeat()).ok).toBe(true);
    expect(receiver.readAll()).toEqual(["WATCHDOG=1"]);
  });

  test("a relative, NUL-bearing or oversized address is refused before libc is called", async () => {
    for (const notifySocket of ["relative.sock", "/bad\0suffix", `/${"x".repeat(UNIX_PATH_BYTES)}`]) {
      expect((await serviceWith([["NOTIFY_SOCKET", notifySocket]]).ready()).ok).toBe(false);
    }
  });
});
