import { expect, test } from "bun:test";
import { EXIT, runCli } from "./_pipe-control-cli.ts";

/* `seatd withdraw-message` over a real socket: what it asks, what it says, and what a refusal exits with. */

const SERVED = { verb: "withdrawMessage", capabilities: ["message-withdrawal-v1"] };

test("a withdrawn message is said to a person and to a script, asked for by its id", async () => {
  const daemon = { ...SERVED, reply: { ok: true, result: { messageId: "m-1", withdrawn: true } } };
  const person = await runCli(["withdraw-message", "m-1"], daemon);
  expect(person.code).toBe(EXIT.ok);
  expect(person.asked).toEqual([{ verb: "withdrawMessage", args: { messageId: "m-1" } }]);
  expect(person.out.join("\n")).toContain("nothing of it was sent");
  const script = await runCli(["--json", "withdraw-message", "m-1"], daemon);
  expect(script.out.map((line) => JSON.parse(line))).toEqual([
    { ok: true, command: "withdrawMessage", result: { messageId: "m-1", withdrawn: true } },
  ]);
});

test("a message that cannot be taken back exits 4 with the daemon's reason, an unknown one 3", async () => {
  const refusal = { ok: false, error: "BACKEND_DENIED" };
  const sent = await runCli(["withdraw-message", "m-1"], {
    ...SERVED,
    reply: { ...refusal, reason: "message m-1 was sent already" },
  });
  expect(sent.code).toBe(EXIT.refused);
  expect(sent.err.join("\n")).toContain("message m-1 was sent already");
  const unknown = await runCli(["withdraw-message", "m-0"], {
    ...SERVED,
    reply: { ...refusal, reason: "unknown message id" },
  });
  expect(unknown.code).toBe(EXIT.unknown);
});

test("a daemon that cannot take messages back is asked nothing", async () => {
  const older = await runCli(["withdraw-message", "m-1"], {
    verb: "withdrawMessage",
    capabilities: [],
    reply: {},
  });
  expect(older.code).toBe(EXIT.refused);
  expect(older.asked).toEqual([]);
});
