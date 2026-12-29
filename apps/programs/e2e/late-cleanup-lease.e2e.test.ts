import { expect, test } from "bun:test";
import { retireAfterLeaseChange } from "./_late-cleanup-lease.ts";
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
  "a retried cleanup whose environment another run took meanwhile still reports the failed cleanup",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const verdict = await retireAfterLeaseChange(daemon, "taken");
    expect(verdict.fault).toContain("Lease for tool remains quarantined");
    expect(verdict.isRetired).toBe(false);
    expect(verdict.cut).toMatchObject({
      phase: "closed",
      cleanup: "failed",
      values: { answer: EXPECTED_ANSWER },
    });
    expect(verdict.environment).toMatchObject({ fence: verdict.fence + 1 });
    expect(verdict.environment).not.toMatchObject({ state: "available" });
  },
  LIMIT_MS,
);
