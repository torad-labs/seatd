import { expect, test } from "bun:test";
import { fixture, TIMEOUT_MS } from "./_batch.ts";
import { compileCampaignBundle, execute, executeStrippedCampaign } from "./_portable.ts";

const DOMAIN_TABLE_PATTERN = /gym|signal|allocation|credit|reward|episode/iu;

test(
  "a dark lamp blocks release but completes a measurement, including inside a second host",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const direct = await execute(daemon, "direct");
    const wrapped = await execute(daemon, "wrapped");
    const nested = await execute(daemon, "nested");
    const payload = JSON.stringify({ subject: "desk", arguments: { lamp: "desk" } });
    const reading = { request: { action: "inspect", payload }, outcome: "measured", fields: { lit: false } };
    for (const record of [direct, wrapped, nested]) {
      expect(record.receipts).toMatchObject([reading]);
      expect(record.cut.receipt).toEqual(record.receipts[0]);
    }
    expect(direct.cut).toMatchObject({ disposition: "failure", values: { "meter.lamp": "desk" } });
    expect(wrapped.cut).toMatchObject({ disposition: "success", values: { "trial.meter.lamp": "desk" } });
    expect(nested.cut).toMatchObject({ disposition: "failure", values: { "meter.trial.lamp": "desk" } });
  },
  TIMEOUT_MS,
);

test(
  "the managed switch and the native episode close on the same trial and observation",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const live = await execute(daemon, "interactive");
    const native = await execute(daemon, "native");
    const { subject } = live;
    expect(native.subject).toBe(subject);
    expect(live.cut.disposition).toBe("success");
    expect(native.cut.disposition).toBe("success");
    const evidence = JSON.stringify({ subject, lit: false });
    const fields = { observationVersion: "2", evidence, end: "terminated" };
    expect(native.receipts).toMatchObject([{ request: { action: "episode" }, outcome: "closed", fields }]);
    expect(live.receipts).toMatchObject([
      { request: { action: "reset" }, outcome: "ready" },
      { request: { action: "step" }, outcome: "advanced" },
      { request: { action: "step" }, outcome: "closed", fields },
    ]);
    const [start, first, second] = live.receipts;
    if (!(start && first && second)) {
      throw new Error("Incomplete interactive journal");
    }
    const epoch = start.fields?.epoch;
    expect(epoch).toBeString();
    expect(start.fields?.goalAlreadyMet).toBe(false);
    expect(first.fields?.epoch).toBe(epoch);
    expect(second.fields?.epoch).toBe(epoch);
    expect(native.receipts[0]?.fields?.epoch).toBeUndefined();
    expect(JSON.parse(first.request.payload)).toMatchObject({
      arguments: { subject, epoch, observationVersion: "0" },
    });
    expect(JSON.parse(second.request.payload)).toMatchObject({
      arguments: { subject, epoch, observationVersion: "1" },
    });
    expect(second.request.binding).toEqual(start.request.binding);
    expect(first.request.operation).not.toBe(second.request.operation);
    expect(live.cut.proof).toBe(second.application);
    expect(native.cut.proof).toBe(native.receipts[0]?.application);
  },
  TIMEOUT_MS,
);

test(
  "a compiled multi-role @seatd/gym plan runs, recovers, and replays without @seatd/gym or @seatd/signals",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const bundle = await compileCampaignBundle(daemon.place.home);

    // Compiled plan JSON is pure Layer-1 ProgramPlan with zero @seatd/gym or @seatd/signals references.
    expect(bundle.planJson).not.toContain("@seatd/gym");
    expect(bundle.planJson).not.toContain("@seatd/signals");

    const ran = await executeStrippedCampaign(daemon, bundle);
    expect(ran.slots.map((slot) => slot.id)).toEqual(["slot-0", "slot-1"]);
    for (const slot of ran.slots) {
      expect(slot.cut.disposition).toBe("success");
      expect(slot.replayed).toEqual(slot.cut);
      expect(slot.receipts).toMatchObject([
        { request: { action: "reset" }, outcome: "ready" },
        { request: { action: "step" }, outcome: "advanced" },
        { request: { action: "step" }, outcome: "closed" },
      ]);
    }

    // Replay performs zero additional external dispatches.
    expect(ran.dispatchCountBeforeReplay).toBeGreaterThan(0);
    expect(ran.dispatchCountAfterReplay).toBe(ran.dispatchCountBeforeReplay);

    // workflows.sqlite stays 100% domain-blind: zero gym, signal, credit, or RL tables.
    for (const table of ran.sqliteTables) {
      expect(table).not.toMatch(DOMAIN_TABLE_PATTERN);
    }
  },
  TIMEOUT_MS,
);

test(
  "trials({ concurrency: 2 }) multi-slot @seatd/gym lesson runs in parallel with workspace: isolated",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const bundle = await compileCampaignBundle(daemon.place.home, {
      workspace: "isolated",
      concurrency: 2,
    });
    const ran = await executeStrippedCampaign(daemon, bundle);
    expect(ran.slots.map((slot) => slot.id)).toEqual(["slot-0", "slot-1"]);
    for (const slot of ran.slots) {
      expect(slot.cut.disposition).toBe("success");
      expect(slot.replayed).toEqual(slot.cut);
      expect(slot.receipts).toMatchObject([
        { request: { action: "reset" }, outcome: "ready" },
        { request: { action: "step" }, outcome: "advanced" },
        { request: { action: "step" }, outcome: "closed" },
      ]);
    }
  },
  TIMEOUT_MS,
);
