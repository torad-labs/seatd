import { afterAll, expect, test } from "bun:test";
import { fixture } from "../adapters/host-files/_native-fixture.ts";
import { exchangeRecords } from "../adapters/sqlite/exchange.sqlite.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import { user } from "../translators/_desktop-cases.ts";
import { a, tool } from "../translators/_desktop-samples.ts";
import { messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { type OwnerCli, withCli } from "./_owner-cli.adapter.ts";
import { arrayField, recordField, stringField } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";

afterAll(endOwned);

async function runOne(s: OwnerCli): Promise<readonly unknown[]> {
  const text = "synthetic input";
  await s.send(user(a, text));
  const result = (): JsonRecord | undefined => s.frames.find((f) => f.type === "result");
  await s.wait(
    async () => result() !== undefined || (await messagesGivenIn(s.home)).length > 0,
    "the alternate Desktop path writes to the fake AGY",
  );
  const messages = await messagesGivenIn(s.home);
  if (messages.length !== 1 || messages[0]?.text !== text) {
    throw new Error("The provider did not receive exactly one copy of the input");
  }
  const owner = await s.program();
  const args = arrayField(await owner.cue({ cue: "state" }), "args");
  if (!args.includes("--output-format")) {
    throw new Error("Expected the AGY print transport");
  }
  await owner.cue({ cue: "say", text: "synthetic answer" });
  await owner.cue({ cue: "endTurn" });
  await s.wait(() => result() !== undefined, "the original input gets an answer");
  const answer = result();
  if (answer?.[wireNames.isError] !== false || answer[wireNames.userMessageUuid] !== a) {
    throw new Error("Missing successful Desktop result for the original UUID");
  }
  return args;
}

for (const wire of ["direct", "desktop", "standalone"] as const) {
  test(`[ELI-09] ${wire} preserves default native permissions in the actual AGY argv`, () =>
    withCli(wire, {}, async (s) => {
      expect(await runOne(s)).not.toContain("--dangerously-skip-permissions");
    }));

  test(`[ELI-09] ${wire} journals both directions of an answered Desktop exchange`, () =>
    withCli(wire, {}, async (s) => {
      await runOne(s);
      const journals = fixture
        .readdirSync(s.home)
        .map((folder) => fixture.join(s.home, folder, "exchange.sqlite"))
        .filter((path) => fixture.existsSync(path));
      expect(journals).toHaveLength(1);
      const db = exchangeRecords(String(journals[0]));
      try {
        expect(
          db
            .query(
              "SELECT count(*) FROM exchange AS a JOIN exchange AS b ON a.correlation=b.correlation " +
                "WHERE a.direction='to-adapter' AND a.operation='submit' AND a.phase='attempt' " +
                "AND b.direction='to-translator' AND b.operation='terminal' AND b.phase='outcome' AND a.seq<b.seq",
            )
            .values(),
        ).toEqual([[1]]);
      } finally {
        db.close();
      }
    }));
}

// A normal foreground call crosses the CLI, asks Desktop for approval and
// completes. AGY never announces a task or gives it a background identity.
test("[ELI-09] alternate Desktop cannot assign a task ID to a foreground call alone", () =>
  withCli("desktop", {}, async (s) => {
    await s.send(user(a, "synthetic input"));
    await s.wait(async () => (await messagesGivenIn(s.home)).length === 1, "the AGY input");
    const owner = await s.program();
    const args = { [wireNames.commandLine]: "git status" };
    const decision = await owner.cue({ cue: "call", callId: tool, name: "run_command", args });
    expect(decision.decision).toBe("allow");
    expect(typeof decision.step).toBe("number");
    await owner.cue({
      cue: "result",
      step: Number(decision.step),
      status: "DONE",
      text: "synthetic",
      exitCode: 0,
    });
    await owner.cue({ cue: "say", text: "synthetic answer" });
    await owner.cue({ cue: "endTurn" });
    await s.wait(() => s.frames.some((frame) => frame.type === "result"), "the foreground result");
    expect(s.frames.find((frame) => frame.type === "result")).toMatchObject({
      [wireNames.userMessageUuid]: a,
      [wireNames.isError]: false,
    });
    const card = s.frames.find((frame) => recordField(frame, "request")?.subtype === "can_use_tool");
    expect(stringField(card, wireNames.requestId)).toBeTruthy();
    expect(s.frames.filter((frame) => frame.subtype === "task_started")).toEqual([]);
  }));
