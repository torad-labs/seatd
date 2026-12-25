import { expect, test } from "bun:test";
import type { FleetRequest } from "@seatd/protocol/fleet";
import { createTaskManager } from "./task.service.ts";
import type { TaskStore } from "./task-store.port.ts";

type Open = () => TaskStore & Disposable;
type WithFile = (run: (open: Open) => void) => Promise<void>;
const worker = { seatId: "owner", now: 1 };
const review = { seatId: undefined, now: 2 };
const later = 3;
const target = { id: "build", attempt: 1 };
const assign = { action: "assign", id: target.id, seat: "worker", goal: "release", criteria: "ci" } as const;
const sha1Length = 40;
const sha256Length = 64;
const commit = "a".repeat(sha1Length);
const digest = "b".repeat(sha256Length);
const report = { action: "report", ...target, artifact: "AAAAAAA" } as const;

function checked(hash: string, proof: string): Required<Extract<FleetRequest, { action: "verify" }>> {
  return {
    action: "verify",
    ...target,
    verifier: `git:${hash} exit:0 sha256:${proof}`,
    check: { commit: hash, digest: proof },
  };
}
const legacy = checked(commit, digest);
const verify: typeof legacy = { ...legacy, check: { ...legacy.check, program: "d".repeat(sha256Length) } };

function seed(store: TaskStore): void {
  const tasks = createTaskManager(store);
  tasks.change({ ...worker, request: assign });
  tasks.change({ ...worker, request: report });
}

function verificationTests(open: Open): void {
  test("only evidence for the reported commit can release a dependent", () => {
    using store = open();
    seed(store);
    const tasks = createTaskManager(store);
    const ship = { ...assign, id: "ship", dependsOn: [target.id] };
    tasks.change({ ...worker, request: ship });
    const before = tasks.list(review.now);
    for (const request of [
      checked("c".repeat(sha1Length), digest),
      checked(report.artifact, digest),
      checked(commit, "short"),
      { ...verify, check: { ...verify.check, program: "not a hash" } },
      { ...verify, verifier: "other" },
    ]) {
      expect(tasks.change({ ...review, request }).ok).toBe(false);
      expect(tasks.list(review.now)).toEqual(before);
    }
    expect(tasks.change({ ...review, request: verify })).toMatchObject({
      ok: true,
      value: { state: "verified", check: verify.check, verifier: verify.verifier },
    });
    expect(store.active(worker.seatId)).toMatchObject({ id: ship.id, state: "assigned" });
  });

  test("manual and legacy evidence are not checks; a later check leaves the original attestation intact", () => {
    for (const verifier of ["signed off", verify.verifier]) {
      using store = open();
      seed(store);
      const tasks = createTaskManager(store);
      const manual = { action: "verify", ...target, verifier } as const;
      expect(tasks.change({ ...review, request: manual }).ok).toBe(true);
      const attestation = store.get(target.id)?.task;
      if (attestation === undefined) {
        throw new Error("missing manual verification");
      }
      expect(attestation).not.toHaveProperty("check");
      const next = { ...attestation, check: verify.check };
      expect(tasks.change({ ...review, now: later, request: verify })).toEqual({ ok: true, value: next });
      expect(tasks.change({ ...review, now: later, request: manual })).toEqual({ ok: true, value: next });
      expect(tasks.change({ ...review, now: later, request: verify })).toEqual({ ok: true, value: next });
      expect(store.get(target.id)?.task).toEqual(next);
    }
  });
}

export function runVerificationContract(open: Open, withFile: WithFile): void {
  verificationTests(open);

  test("an earlier check without a program identity cannot be relabelled after the fact", () => {
    using store = open();
    seed(store);
    const tasks = createTaskManager(store);
    const original = tasks.change({ ...review, request: legacy });
    expect(original.ok).toBe(true);
    expect(tasks.change({ ...review, request: verify }).ok).toBe(false);
    expect(tasks.change({ ...review, request: legacy })).toEqual(original);
  });

  test("a lost acknowledgement survives reopen; neither conflicting evidence nor archival rewrites it", async () => {
    await withFile((reopen) => {
      {
        using store = reopen();
        seed(store);
        createTaskManager(store).change({ ...review, request: verify });
      }
      using store = reopen();
      const tasks = createTaskManager(store);
      const saved = store.get(target.id)?.task;
      if (saved === undefined) {
        throw new Error("missing checked result");
      }
      expect(saved).toMatchObject({ state: "verified", check: verify.check, updatedAt: review.now });
      expect(tasks.change({ ...review, now: later, request: verify })).toEqual({ ok: true, value: saved });
      for (const request of [
        legacy,
        { ...verify, check: { ...verify.check, program: "c".repeat(sha256Length) } },
        { ...verify, check: { ...verify.check, digest: "c".repeat(sha256Length) } },
        { ...verify, check: { ...verify.check, commit: "a".repeat(sha256Length) } },
        { action: "verify", ...target, verifier: "another reviewer" } as const,
      ]) {
        expect(tasks.change({ ...review, request }).ok).toBe(false);
        expect(store.get(target.id)?.task).toEqual(saved);
      }
      tasks.change({ ...review, request: { action: "archive", ...target } });
      expect(store.get(target.id)).toEqual({ isArchived: true, task: saved, revision: 3 });
    });
  });
}
