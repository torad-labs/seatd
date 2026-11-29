import { hostServiceContract, type ManagerWorld } from "./host-service.contract.ts";
import { createHostServiceMemory, type HostServiceMemory, type ToldMessage } from "./host-service.memory.ts";

/** The share of the limit the memory manager asks a beat at, as systemd's own advice is. */
const BEAT_SHARE = 3;
const VARIABLES = ["MEMORY_MANAGER_SOCKET", "MEMORY_MANAGER_RUN"];

/** A manager in memory over a clock of its own, which moves only when the suite lets time pass. */
function memoryWorld(): ManagerWorld {
  const clock = { ms: 0 };
  const services: HostServiceMemory[] = [];
  const now = (): number => clock.ms;
  const made = (service: HostServiceMemory): HostServiceMemory => {
    services.push(service);
    return service;
  };
  return {
    managed: (watchdogLimitMs?: number): HostServiceMemory => {
      let watchdogIntervalMs: number | undefined;
      if (watchdogLimitMs !== undefined) {
        watchdogIntervalMs = Math.floor(watchdogLimitMs / BEAT_SHARE);
      }
      return made(
        createHostServiceMemory({
          isManaged: true,
          ownVariables: VARIABLES,
          watchdogIntervalMs,
          watchdogLimitMs,
          now,
        }),
      );
    },
    unmanaged: (): HostServiceMemory => made(createHostServiceMemory({ now })),
    managerVariables: (): readonly string[] => VARIABLES,
    received: (): readonly ToldMessage[] =>
      services.flatMap((service) => service.told()).toSorted((left, right) => left.at - right.at),
    pass: (ms: number): Promise<void> => {
      clock.ms += ms;
      return Promise.resolve();
    },
    now,
    end: (): void => undefined,
  };
}

hostServiceContract("in memory", memoryWorld);
