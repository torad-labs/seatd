import { expect, test } from "bun:test";
import { err } from "@seatd/protocol/protocol-result";
import { type Connect, ConnectedTerminal } from "./terminal-daemon.service.ts";

test("everybody who asks while the daemon is being reached waits for the one connection", async () => {
  const reached = Promise.withResolvers<Awaited<ReturnType<Connect>>>();
  let connecting = reached.promise;
  const terminal = new ConnectedTerminal(() => {
    const current = connecting;
    connecting = Promise.resolve(err({ reason: "new connection failed" }));
    return current;
  }, "writer-tty");
  const answers = [terminal.isAlive(), terminal.turn("message"), terminal.send({ id: "a", text: "hello" })];
  reached.resolve(err({ reason: "nobody is there" }));
  const unanswered = { kind: "unanswered", reason: "nobody is there" } as const;
  expect(await Promise.all(answers)).toEqual([unanswered, unanswered, unanswered]);
  expect(await terminal.isAlive()).toEqual({ kind: "unanswered", reason: "new connection failed" });
});
