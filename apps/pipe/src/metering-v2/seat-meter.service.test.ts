import { expect, test } from "bun:test";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
import { createFleetMeterConsumer } from "./fleet-meter.service.ts";
import { SeatMeter } from "./seat-meter.service.ts";

const STEP_MS = 10;
const TURNS = 3;
const TOKENS = 7;

function line(fields: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify(fields)}\n`;
}

/** Turns that each ask something and leave it open, spend, and end. */
async function said(generation: number): Promise<readonly AdapterFact[]> {
  const { driver } = claudeStreamAdapter("owner");
  await driver.initialize(1);
  if (generation > 1) {
    await driver.replace(generation);
  }
  const chunk = Array.from({ length: TURNS }, (_, turn) => {
    const native = `ask-${turn}`;
    const request = Object.fromEntries([
      ["subtype", "can_use_tool"],
      ["tool_name", "Bash"],
      ["tool_use_id", native],
      ["input", {}],
    ]);
    return (
      line({ type: "assistant", message: { content: [] } }) +
      line({ type: "control_request", ...Object.fromEntries([["request_id", native]]), request }) +
      line(
        Object.fromEntries([
          ["type", "result"],
          ["subtype", "success"],
          ["uuid", crypto.randomUUID()],
          ["session_id", "s"],
          ["total_cost_usd", generation + turn],
          [
            "usage",
            Object.fromEntries([
              ["input_tokens", 0],
              ["output_tokens", TOKENS],
            ]),
          ],
        ]),
      )
    );
  }).join("");
  return (await driver.receive({ generation, chunk })).facts;
}

test("one account adds up to what the fleet meter counts for it, over a replacement too", async () => {
  const owner = { attemptId: "seat", owner: "seat" };
  const { catalog } = claudeStreamAdapter("owner");
  const fleet = createFleetMeterConsumer({ catalog, initialOwner: owner });
  const seat = new SeatMeter(catalog);
  let at = 0;
  for (const fact of [...(await said(1)), ...(await said(2))]) {
    at += STEP_MS;
    fleet.consumeFact(fact, at);
    seat.consumeFact(fact, at);
    expect(seat.totals(at)).toEqual(fleet.snapshot(at).attempts.seat ?? seat.totals(at));
  }
  expect(seat.totals(at)).toMatchObject({
    turnsEnded: TURNS * 2,
    tokens: TOKENS * TURNS * 2,
    spendUsd: (TURNS - 1) * 2,
    openApprovals: 0,
  });
  expect(seat.totals(at).humanWaitMs).toBeGreaterThan(0);
});
