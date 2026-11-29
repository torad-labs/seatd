import type { ManagerWorld } from "../host-service.contract.ts";
import type { ManagerMessage, ToldMessage } from "../host-service.memory.ts";
import type { HostService, NotifyFailure } from "../host-service.port.ts";
import { err, ok, type Result } from "../result.ts";
import { createLaunchdService } from "./launchd-service.adapter.ts";

/*
 * launchd played for the service's suite (.dev/plans/macos-support, milestone 12): each service runs in a child process
 * started with the variables a launchd job has (_launchd-service-child.ts), since its alarm is the process's and would
 * end the test runner. What reaches the manager is what reached the kernel's alarm. The answers known from the
 * environment alone come from the adapter built here over the same variables; the calls go to the child's.
 */

const CHILD = `${import.meta.dir}/_launchd-service-child.ts`;
const MICROSECONDS_PER_MILLISECOND = 1000;
/** The label the world's jobs are loaded under, as the plist's `Label` would name them. */
const LABEL = "ai.torad.seatd-test";
/** The variables launchd set in the job whose environment milestone 12 read on macOS 15.6, and the plist's limit. */
const MANAGER_VARIABLES = ["XPC_SERVICE_NAME", "XPC_FLAGS", "WATCHDOG_USEC"];

/** What the child answered for one call. */
interface Reply {
  readonly call: ManagerMessage;
  readonly isOk: boolean;
  readonly told: readonly ManagerMessage[];
}

/** How a service's process ended, and when, by the epoch millisecond. */
interface Ended {
  readonly code: number | null;
  readonly signal: string | null;
  readonly at: number;
}

/** A service in its own process: the service, and its process, which a test can hold and see end. */
interface ServiceProcess {
  readonly service: HostService;
  /** Holds the process's main thread for `ms`, from now; answers when the hold was asked for. */
  hold(ms: number): Promise<number>;
  /** How the process ended; it is started at the service's first call, so a service never called never ends. */
  ended(): Promise<Ended>;
}

/** launchd's world, with what only it can show: a service whose process a test holds and sees end. */
interface LaunchdWorld extends ManagerWorld {
  managedProcess(watchdogLimitMs?: number): ServiceProcess;
}

function jobEnvironment(isManaged: boolean, watchdogLimitMs: number | undefined): Record<string, string> {
  const pairs: [string, string][] = [["PATH", Bun.env.PATH ?? "/usr/bin:/bin"]];
  if (isManaged) {
    pairs.push(["XPC_SERVICE_NAME", LABEL], ["XPC_FLAGS", "0x0"]);
  }
  if (watchdogLimitMs !== undefined) {
    pairs.push(["WATCHDOG_USEC", String(watchdogLimitMs * MICROSECONDS_PER_MILLISECOND)]);
  }
  return Object.fromEntries(pairs);
}

function failureOf(reply: Reply): Result<void, NotifyFailure> {
  if (reply.isOk) {
    return ok();
  }
  return err({ reason: `the job's ${reply.call} failed` });
}

/** A service's process once it is started, and how it ends. */
interface Running {
  readonly child: Bun.Subprocess;
  readonly ended: Promise<Ended>;
}

/** A signal's name as Bun reports it, which its types also allow as a number. */
function signalNameOf(signal: number | string | null): string | null {
  if (signal === null) {
    return null;
  }
  return String(signal);
}

/** The world's bookkeeping: what reached the manager, and every process it started, which it ends with it. */
interface Records {
  readonly received: ToldMessage[];
  readonly started: Bun.Subprocess[];
}

/** A service whose calls run in a process of its own, started at the first one. */
function serviceProcess(env: Record<string, string>, records: Records): ServiceProcess {
  const local = createLaunchdService({
    env,
    label: LABEL,
    alarm: (): number => {
      throw new Error(
        "the world's own copy of the service answers from the environment only, and never arms",
      );
    },
  });
  const waiting: ((reply: Reply) => void)[] = [];
  const start = (): Running => {
    const child = Bun.spawn([process.execPath, CHILD, LABEL], {
      env,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      ipc: (reply: Reply): void => {
        for (const told of reply.told) {
          records.received.push({ message: told, at: Date.now() });
        }
        waiting.shift()?.(reply);
      },
    });
    records.started.push(child);
    const ended = child.exited.then(
      (): Ended => ({ code: child.exitCode, signal: signalNameOf(child.signalCode), at: Date.now() }),
    );
    return { child, ended };
  };
  let running: Running | undefined;
  const started = (): Running => {
    running ??= start();
    return running;
  };
  const call = (message: ManagerMessage): Promise<Result<void, NotifyFailure>> =>
    new Promise((resolve) => {
      waiting.push((reply) => resolve(failureOf(reply)));
      started().child.send({ call: message });
    });
  return {
    service: {
      isManaged: local.isManaged,
      ownVariables: local.ownVariables,
      watchdogInterval: (): number | undefined => local.watchdogInterval(),
      watchdogLimit: (): number | undefined => local.watchdogLimit(),
      ready: (): Promise<Result<void, NotifyFailure>> => call("ready"),
      heartbeat: (): Promise<Result<void, NotifyFailure>> => call("heartbeat"),
      stopping: (): Promise<Result<void, NotifyFailure>> => call("stopping"),
    },
    hold: (ms: number): Promise<number> => {
      started().child.send({ holdMs: ms });
      return Promise.resolve(Date.now());
    },
    ended: (): Promise<Ended> => started().ended,
  };
}

/** A world of its own for one test: integration tests run concurrently, and each service has its own process. */
export function launchdWorld(): LaunchdWorld {
  const records: Records = { received: [], started: [] };
  const managedProcess = (watchdogLimitMs?: number): ServiceProcess =>
    serviceProcess(jobEnvironment(true, watchdogLimitMs), records);
  return {
    managed: (watchdogLimitMs?: number): HostService => managedProcess(watchdogLimitMs).service,
    managedProcess,
    unmanaged: (): HostService => serviceProcess(jobEnvironment(false, undefined), records).service,
    managerVariables: (): readonly string[] => MANAGER_VARIABLES,
    received: (): readonly ToldMessage[] => [...records.received],
    pass: (ms: number): Promise<void> => Bun.sleep(ms),
    now: (): number => Date.now(),
    end: (): void => {
      for (const child of records.started) {
        child.kill("SIGKILL");
      }
    },
  };
}
