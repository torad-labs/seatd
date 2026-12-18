import { expect, test } from "bun:test";
import { type Look, PLAIN_LOOK } from "../style/look.policy.ts";
import type { Output } from "./cli-environment.types.ts";
import { startSpinner } from "./spinner.service.ts";

/** Standard error as a terminal the spinner draws on: what it took, and how many draws were asked of it. */
interface RefusingTerminal {
  readonly output: Output;
  readonly drawn: string[];
  asked(): number;
}

/** A terminal refusing every draw from the `failFrom`th on; `asked` counts refused draws too. */
function terminalErr(failFrom: number): RefusingTerminal {
  const drawn: string[] = [];
  const draws = { asked: 0 };
  const output: Output = {
    out: (): void => undefined,
    err: (): void => undefined,
    drawErr: (text: string): Promise<void> => {
      draws.asked += 1;
      if (draws.asked >= failFrom) {
        return Promise.reject(new Error("EIO: the terminal went away"));
      }
      drawn.push(text);
      return Promise.resolve();
    },
  };
  return { output, drawn, asked: (): number => draws.asked };
}

const LIVE_LOOK: Look = { ...PLAIN_LOOK, isLive: true };

test("a draw standard error refuses stops the spinner and never fails the command it waits on", async () => {
  const { output, drawn } = terminalErr(2);
  const spinner = startSpinner({ output, look: LIVE_LOOK, isJson: false, text: "waiting", now: () => 0 });
  spinner.say("still waiting");
  await expect(spinner.stop()).resolves.toBeUndefined();
  expect(drawn).toHaveLength(1);
});

test("after a refused draw, no frame already queued behind it is drawn, nor the clearing line", async () => {
  const { output, asked } = terminalErr(1);
  const spinner = startSpinner({ output, look: LIVE_LOOK, isJson: false, text: "waiting", now: () => 0 });
  await spinner.stop();
  expect(asked()).toBe(1);
});

test("a spinner whose every draw is taken clears its line when stopped", async () => {
  const { output, drawn } = terminalErr(Number.POSITIVE_INFINITY);
  const spinner = startSpinner({ output, look: LIVE_LOOK, isJson: false, text: "waiting", now: () => 0 });
  await spinner.stop();
  expect(drawn.at(-1)).toBe("\r\u001b[2K");
});

test("a draw refused because the stream's socket is closed stops the spinner without failing the command", async () => {
  const drawn: string[] = [];
  const output: Output = {
    out: (): void => undefined,
    err: (): void => undefined,
    drawErr: (text: string): Promise<void> => {
      drawn.push(text);
      return Promise.reject(Object.assign(new Error("Socket is closed"), { code: "ERR_SOCKET_CLOSED" }));
    },
  };
  const spinner = startSpinner({ output, look: LIVE_LOOK, isJson: false, text: "waiting", now: () => 0 });

  await expect(spinner.stop()).resolves.toBeUndefined();
  expect(drawn).toHaveLength(1);
});
