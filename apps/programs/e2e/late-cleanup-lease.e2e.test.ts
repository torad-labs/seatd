import { expect, test } from "bun:test";
import { retireAfterLeaseChange, retireBesideSlowTool } from "./_late-cleanup-lease.ts";
import { isolated, LIMIT_MS } from "./_program-session.ts";

const EXPECTED_ANSWER = 42;

test(
  "a retried cleanup that finds its own lease already reset ends the run as the success it was",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const verdict = await retireAfterLeaseChange(daemon, "reset");
    expect(verdict.fault).toBeUndefined();
    expect(verdict.isRetired).toBe(true);
    expect(verdict.cut).toMatchObject({
      phase: "closed",
      cleanup: "proven",
      disposition: "success",
      values: { answer: EXPECTED_ANSWER },
    });
    expect(verdict.environment).toMatchObject({ state: "available", fence: verdict.fence });
  },
  LIMIT_MS,
);

test(
  "a retried cleanup whose reset environment another run has since taken succeeds and leaves that lease alone",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const verdict = await retireAfterLeaseChange(daemon, "taken");
    expect(verdict.fault).toBeUndefined();
    expect(verdict.isRetired).toBe(true);
    expect(verdict.cut).toMatchObject({ phase: "closed", cleanup: "proven", disposition: "success" });
    expect(verdict.environment).toMatchObject({ state: "leased", fence: verdict.fence + 1 });
  },
  LIMIT_MS,
);

test(
  "a tool that overruns its cleanup allowance does not fail the run for the tool retired after it",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const verdict = await retireBesideSlowTool(daemon);
    expect(verdict.fault).toBeUndefined();
    expect(verdict.isRetired).toBe(true);
    expect(verdict.cut).toMatchObject({
      phase: "closed",
      cleanup: "proven",
      disposition: "success",
      values: { answer: EXPECTED_ANSWER },
    });
    expect(verdict.environment).toMatchObject({ state: "available", fence: verdict.fence });
  },
  LIMIT_MS,
);
