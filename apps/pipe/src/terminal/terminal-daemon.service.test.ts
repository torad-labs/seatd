import { expect, test } from "bun:test";
import { err } from "@seatd/protocol/protocol-result";
import { type Connect, ConnectedTerminal } from "./terminal-daemon.service.ts";

test("everybody who asks while the daemon is being reached waits for the one connection", async () => {
  const reached = Promise.withResolvers<Awaited<ReturnType<Connect>>>();
  let attempts = 0;
  const terminal = new ConnectedTerminal(() => {
    attempts += 1;
    return reached.promise;
  }, "writer-tty");
  const answers = [terminal.isAlive(), terminal.turn("message"), terminal.send({ id: "a", text: "hello" })];
  reached.resolve(err({ reason: "nobody is there" }));
  const unanswered = { kind: "unanswered", reason: "nobody is there" } as const;
  expect(await Promise.all(answers)).toEqual([unanswered, unanswered, unanswered]);
  expect(attempts).toBe(1);
  await terminal.isAlive();
  expect(attempts).toBe(2);
});
