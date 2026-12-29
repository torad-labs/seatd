import { expect, test } from "bun:test";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { claudeStreamAdapter } from "../drivers/claude-stream-adapter.service.ts";
import { FleetMeter } from "./fleet-meter.service.ts";
import { SeatMeter } from "./seat-meter.service.ts";

const STEP_MS = 10;
const TURNS = 3;
const TOKENS = 7;
const CONTEXT = "seatd_context_tokens";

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

test("one account adds up to what the fleet meter bills, over a replacement too", async () => {
  const { catalog } = claudeStreamAdapter("owner");
  const fleet = new FleetMeter(catalog);
  const billed = (measurement: "tokens" | "spend"): number =>
    fleet
      .snapshot()
      .records.filter((record) => record.measurement === measurement)
      .reduce((total, record) => total + record.delta, 0);
  const seat = new SeatMeter(catalog);
  let at = 0;
  for (const fact of [...(await said(1)), ...(await said(2))]) {
    at += STEP_MS;
    fleet.consumeFact(fact);
    seat.consumeFact(fact, at);
    expect(seat.totals(at), fact.id).toMatchObject({ tokens: billed("tokens"), spendUsd: billed("spend") });
  }
  expect(seat.totals(at)).toMatchObject({
    turnsEnded: TURNS * 2,
    tokens: TOKENS * TURNS * 2,
    spendUsd: (TURNS - 1) * 2,
    openApprovals: 0,
  });
  expect(seat.totals(at).humanWaitMs).toBeGreaterThan(0);
});

test("a program that replaces another takes over neither what that one asked nor how full it was", async () => {
  const { catalog, driver } = claudeStreamAdapter("owner");
  await driver.initialize(1);
  const native = Object.fromEntries([["request_id", "ask"]]);
  const request = Object.fromEntries([
    ["subtype", "can_use_tool"],
    ["tool_name", "Bash"],
    ["tool_use_id", "ask"],
    ["input", {}],
  ]);
  const ended = { type: "result", subtype: "success", uuid: "r", ...Object.fromEntries([[CONTEXT, TOKENS]]) };
  const chunk =
    line(ended) +
    line({ type: "assistant", message: { content: [] } }) +
    line({ type: "control_request", ...native, request });
  const seat = new SeatMeter(catalog);
  for (const fact of (await driver.receive({ generation: 1, chunk })).facts) {
    seat.consumeFact(fact, 0);
  }
  expect(seat.totals(STEP_MS)).toMatchObject({ openApprovals: 1, contextTokens: TOKENS });
  seat.replaced(2, STEP_MS);
  const after = seat.totals(STEP_MS * 2);
  expect(after).toMatchObject({ openApprovals: 0, humanWaitMs: STEP_MS });
  expect(after.contextTokens).toBeUndefined();
});
