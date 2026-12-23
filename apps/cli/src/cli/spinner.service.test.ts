import { expect, test, vi } from "bun:test";
import { PLAIN_LOOK } from "../style/look.policy.ts";
import type { Output } from "./cli-environment.types.ts";
import { startSpinner } from "./spinner.service.ts";

test("when the terminal refuses a frame, the command succeeds without clearing the line", async () => {
  const drawn: string[] = [];
  let refused: string | undefined;
  const output: Output = {
    out: (): void => undefined,
    err: (): void => undefined,
    drawErr: (text: string): Promise<void> => {
      if (refused === undefined) {
        refused = text;
        return Promise.reject(new Error("EIO: the terminal went away"));
      }
      drawn.push(text);
      return Promise.resolve();
    },
  };
  const spinner = startSpinner({
    output,
    look: { ...PLAIN_LOOK, isLive: true },
    isJson: false,
    text: "waiting",
    now: () => 0,
  });
  spinner.say("still waiting");
  await expect(spinner.stop()).resolves.toBeUndefined();
  expect(refused).toContain("waiting");
  expect(drawn).toEqual([]);
});

test("live progress redraws sanitized updates and clears the last frame on stop", async () => {
  const drawn: string[] = [];
  vi.useFakeTimers();
  try {
    const spinner = startSpinner({
      output: {
        out: () => undefined,
        err: () => undefined,
        drawErr: (line: string): Promise<void> => {
          drawn.push(line);
          return Promise.resolve();
        },
      },
      look: { ...PLAIN_LOOK, isLive: true },
      isJson: false,
      text: "waiting",
      now: Date.now,
    });
    const second = 1000;
    const clear = "\u001b[2J";
    spinner.say(`sent${clear}`);
    vi.advanceTimersByTime(second);
    await spinner.stop();
    expect(drawn[0]).toEndWith("0.0s waiting");
    const escaped = "\\u001b[2J";
    expect(drawn.at(-2)).toEndWith(`1.0s sent${escaped}`);
    expect(drawn.at(-1)).toBe("\r\u001b[2K");
  } finally {
    vi.useRealTimers();
  }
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
  const spinner = startSpinner({
    output,
    look: { ...PLAIN_LOOK, isLive: true },
    isJson: false,
    text: "waiting",
    now: () => 0,
  });

  await expect(spinner.stop()).resolves.toBeUndefined();
  expect(drawn).toHaveLength(1);
});
