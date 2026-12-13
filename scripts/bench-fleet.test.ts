import { expect, test } from "bun:test";
import { alertReceived, Meter, profileOf } from "./bench-fleet-metrics.ts";

test("the 50-seat day is opt-in and invalid profiles do not silently start another run", () => {
  expect(profileOf([])).toEqual({ seats: 3, seconds: 10 });
  expect(profileOf(["--seconds", "86400", "--seats", "50"])).toEqual({ seats: 50, seconds: 86_400 });
  for (const args of [
    ["--seats", "51"],
    ["--seats", "1", "--seats", "2"],
    ["--seconds", "86401"],
    ["--seats", "0"],
    ["--seconds", "0.2"],
    ["--seats"],
    ["--root", "/tmp"],
  ]) {
    expect(() => profileOf(args)).toThrow();
  }
});

test("latency ranks and rate use successes only, retaining failures and a slow tail", () => {
  const meter = new Meter();
  const samples = 100;
  const elapsedMs = 2000;
  for (let ms = 1; ms <= samples; ms += 1) {
    meter.record(ms);
  }
  meter.recordSince(0, false);
  const row = meter.summary(elapsedMs);
  expect(row).toEqual({ successes: 100, errors: 1, perSecond: 50, p50Ms: 50, p95Ms: 95, p99Ms: 99 });
});

test("no successful observations is not zero latency; a long stall is not clipped", () => {
  const meter = new Meter();
  const elapsedMs = 100_000;
  meter.record(null);
  expect(meter.summary(elapsedMs)).toEqual({
    successes: 0,
    errors: 1,
    perSecond: 0,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
  });
  meter.record(elapsedMs);
  expect(meter.summary(elapsedMs).p99Ms).toBe(elapsedMs);
});

test("only the watched task change with its new state counts as an alert", () => {
  const id = "probe";
  const tasks = [{ id, state: "blocked" }];
  const change = { isReset: false, tasks, events: [{ id }] };
  expect(alertReceived(change, id, "blocked")).toBe(true);
  expect(alertReceived({ tasks, events: change.events }, id, "blocked")).toBe(false);
  expect(alertReceived({ ...change, isReset: true }, id, "blocked")).toBe(false);
  expect(alertReceived({ ...change, events: [{ id: "other" }] }, id, "blocked")).toBe(false);
  expect(alertReceived(change, id, "working")).toBe(false);
});
