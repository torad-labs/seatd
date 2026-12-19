import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { inScene, PROGRAM, SCOPE, until } from "./_pipe-scene.ts";
import { cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR, summaryOf } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * A write to a model switch's replacement failing while its answer is still awaited (issue #151). The replacement
 * stopped taking input before it answered; whether the switch was taken is decided by what its output says once read,
 * as when it ends before answering: a reply it already wrote holds the switch, and without one the seat goes back.
 */

const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;
const PAUSE_MS = 25;
const CONTEXT_ASK =
  '{"type":"control_request","request_id":"ctx-1","request":{"subtype":"get_context_usage"}}';
const ACCEPT = '{"type":"control_response","response":{"subtype":"success","request_id":"r1","response":{}}}';

/** What reached the program's input, as far as the launcher has written it. */
function inputOf(started: FakeProcess | undefined): string {
  return started?.read?.join("") ?? "";
}

/** A program's output the test gives lines to, so a reply reaches the launcher only when the test lets it. */
function gatedOutput(): { output: AsyncIterable<Uint8Array>; say(line: string): void; end(): void } {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start: (started: ReadableStreamDefaultController<Uint8Array>): void => {
      controller = started;
    },
  });
  let isEnded = false;
  return {
    output: stream,
    say: (line: string): void => {
      controller?.enqueue(encoder.encode(`${line}\n`));
    },
    end: (): void => {
      if (!isEnded) {
        isEnded = true;
        controller?.close();
      }
    },
  };
}

test("a switch's reply written before a failed write reaches the launcher still takes the switch", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    let launches = 0;
    let replacement: FakeProcess | undefined;
    const writeFailed = Promise.withResolvers<void>();
    const gated = gatedOutput();
    const gatedDeps = {
      ...deps,
      start: (
        argv: readonly string[],
        options: Parameters<typeof deps.start>[1],
      ): ReturnType<typeof deps.start> => {
        launches += 1;
        const child = deps.start(argv, options);
        if (launches !== SECOND_LAUNCH) {
          return child;
        }
        replacement = host.started.at(-1);
        return {
          ...child,
          output: gated.output,
          input: {
            write: async (bytes: Uint8Array): Promise<void> => {
              try {
                await child.input?.write(bytes);
              } catch (error: unknown) {
                writeFailed.resolve();
                throw error;
              }
            },
            end: (): void | Promise<void> => child.input?.end(),
          },
        };
      },
    };
    const desktop = asDesktop(gatedDeps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => inputOf(replacement).includes('"r1"'), "the switch reached the replacement");
    replacement?.closeInput();
    host.send(`${CONTEXT_ASK}\n`);
    await writeFailed.promise;
    // The launcher has taken the failed write and is reading the replacement's output for its answer.
    await Bun.sleep(PAUSE_MS);
    gated.say(ACCEPT);
    gated.end();
    await until(
      () => desktop.seen().map(summaryOf).includes("control_response success r1"),
      "Desktop read the replacement's answer",
    );
    expect(host.started).toHaveLength(SECOND_LAUNCH);
    expect(desktop.seen().map(summaryOf)).not.toContain("control_response error r1");
    expect(host.isReadingCaller()).toBe(true);
    replacement?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a replacement whose input closes with no reply in its output before the launcher reads it goes back", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    let launches = 0;
    let replacement: FakeProcess | undefined;
    const writeFailed = Promise.withResolvers<void>();
    const gated = gatedOutput();
    const gatedDeps = {
      ...deps,
      start: (
        argv: readonly string[],
        options: Parameters<typeof deps.start>[1],
      ): ReturnType<typeof deps.start> => {
        launches += 1;
        const child = deps.start(argv, options);
        if (launches !== SECOND_LAUNCH) {
          return child;
        }
        replacement = host.started.at(-1);
        return {
          ...child,
          output: gated.output,
          input: {
            write: async (bytes: Uint8Array): Promise<void> => {
              try {
                await child.input?.write(bytes);
              } catch (error: unknown) {
                writeFailed.resolve();
                throw error;
              }
            },
            end: (): void | Promise<void> => child.input?.end(),
          },
        };
      },
    };
    const desktop = asDesktop(gatedDeps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => inputOf(replacement).includes('"r1"'), "the switch reached the replacement");
    replacement?.closeInput();
    host.send(`${CONTEXT_ASK}\n`);
    await writeFailed.promise;
    // No reply: the output closes, and the switch is refused as when the replacement ends before answering.
    gated.end();
    await until(
      () => desktop.seen().map(summaryOf).includes("control_response error r1"),
      "Desktop read the failed switch",
    );
    await until(() => host.started.length === THIRD_LAUNCH, "the program the switch replaced started again");
    expect(replacement?.signals).toContain("SIGTERM");
    const [, , rolledBack] = host.started;
    expect(rolledBack?.argv).toContain("--model");
    expect(rolledBack?.argv).toContain("claude-fable-5-2");
    rolledBack?.moveTo(SCOPE);
    rolledBack?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a replacement that already ended before the switch line was written goes back rather than ending the session", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    let launches = 0;
    const gated = gatedOutput();
    gated.end();
    const endedDeps = {
      ...deps,
      start: (
        argv: readonly string[],
        options: Parameters<typeof deps.start>[1],
      ): ReturnType<typeof deps.start> => {
        launches += 1;
        const child = deps.start(argv, options);
        if (launches !== SECOND_LAUNCH) {
          return child;
        }
        return {
          ...child,
          exited: Promise.resolve({ code: 1, signal: undefined }),
          output: gated.output,
          input: {
            write: (): void => {
              throw new Error("EPIPE: the program's input is closed");
            },
            end: (): void => undefined,
          },
        };
      },
    };
    const desktop = asDesktop(endedDeps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    host.send(`${SET_TRANSLATOR}\n`);
    await until(
      () => desktop.seen().map(summaryOf).includes("control_response error r1"),
      "Desktop read the failed switch",
    );
    await until(() => host.started.length === THIRD_LAUNCH, "the program the switch replaced started again");
    expect(desktop.seen().map(summaryOf)).not.toContain("control_response success r1");
    const [, , rolledBack] = host.started;
    expect(rolledBack?.argv).toContain("claude-fable-5-2");
    rolledBack?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
