import type { ManagerMessage } from "../host-service.memory.ts";
import { createLaunchdService } from "./launchd-service.adapter.ts";
import { alarm } from "./libsystem.ts";

/*
 * A process launchd would run, for the launchd service's tests (_launchd-world.ts): its environment is the job's, and
 * its service is the adapter over the real kernel alarm. Each call its parent asks for is made, and the reply says
 * which calls reached the kernel's alarm, which is everything launchd's side of the service tells anyone. Asked to hold,
 * it holds its main thread, and its parent reads how it ended.
 */

/** What the parent asks: one of the service's calls, or to hold the main thread for `holdMs`. */
interface Asked {
  readonly call?: ManagerMessage;
  readonly holdMs?: number;
}

const [label = ""]: readonly string[] = Bun.argv.slice(2);
const context: { current: ManagerMessage | undefined; told: ManagerMessage[] } = {
  current: undefined,
  told: [],
};
const service = createLaunchdService({
  env: Bun.env,
  label,
  alarm: (seconds: number): number => {
    if (context.current !== undefined) {
      context.told.push(context.current);
    }
    return alarm(seconds);
  },
});

async function answer(asked: Asked): Promise<void> {
  if (asked.holdMs !== undefined) {
    Bun.sleepSync(asked.holdMs);
    return;
  }
  const call = asked.call ?? "ready";
  context.current = call;
  context.told = [];
  const result = await service[call]();
  context.current = undefined;
  process.send?.({ call, isOk: result.ok, told: context.told });
}

function errorDetailOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

process.on("message", (asked: Asked) => {
  void answer(asked).catch((error: unknown): void => {
    context.current = undefined;
    process.stderr.write(`launchd-service-child failed: ${errorDetailOf(error)}\n`);
    if (asked.holdMs === undefined) {
      process.send?.({ call: asked.call ?? "ready", isOk: false, told: context.told });
    }
    process.exitCode = 1;
  });
});
