import { expect, test } from "bun:test";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import type { Observation } from "../src/run/evidence.policy.ts";
import { command } from "../src/run/managed.adapter.ts";
import type { Receipt } from "../src/run/reactions.policy.ts";
import { attach, fixture, KEY, PORT, ROLE, send } from "./_attachment.ts";
import { TIMEOUT_MS, writer } from "./_batch.ts";
import { applied, ledger } from "./_batch-peer.ts";

interface Trigger extends Readonly<Record<string, unknown>> {
  readonly port: string;
  readonly trigger: string;
  readonly epoch: number;
  readonly role?: string;
}

const EXPECTED_APPLICATIONS = 2;
const INITIAL: Trigger = { ...KEY, epoch: 1 };
const NEXT: Trigger = { ...KEY, epoch: 2, role: ROLE };
const START: Trigger & { action: string } = { action: "trigger", ...INITIAL };
const RESUME: Trigger & { action: string } = { action: "trigger", ...NEXT };
const ATTACHED: Record<string, unknown> = {
  started: { ok: true, reply: { cut: { phase: "waiting" } } },
  forged: { ok: false },
  pinned: { ok: true },
  changed: { ok: false },
  parent: { ok: true, reply: { cut: { phase: "waiting", frontier: { consumed: [] } } } },
};

async function barrier(daemon: PlainDaemon): Promise<Record<string, unknown>> {
  using _writer = writer(daemon.place.root);
  const attachment = await attach(daemon, "News");
  const wrong = await send(daemon, { ...START, trigger: "other" });
  const prepared = await send(daemon, { action: "prepare", ...INITIAL });
  const ready = await send(daemon, { action: "ready", ...INITIAL, role: ROLE });
  const fenced = await send(daemon, { action: "barrier", ...INITIAL });
  const applications = await ledger(daemon.place.home);
  return { attachment, wrong, prepared, ready, fenced, applications };
}

interface Publication {
  readonly child: string;
  readonly frontier: { consumed: readonly { fact: Observation }[] };
  readonly receipt: Receipt;
}

async function results(daemon: PlainDaemon, subject: string): Promise<Publication> {
  const rows = await ledger(daemon.place.home);
  const draft = rows.find(({ receipt }) => receipt.request.action === "typeset");
  const verdict = rows.find(({ receipt }) => receipt.request.action === "publish");
  if (rows.length !== EXPECTED_APPLICATIONS || !draft || !verdict) {
    throw new Error("Expected exactly one sheet and one independent verdict");
  }
  const { run: child, binding } = draft.receipt.request;
  if (!child.startsWith("child:") || draft.subject !== subject || draft.receipt.outcome !== "check.passed") {
    throw new Error("Expected a successful child print of the inherited subject");
  }
  if (verdict.subject !== subject || verdict.receipt.request.run !== "edition") {
    throw new Error("Expected the parent to check the original subject");
  }
  if (Bun.deepEquals(binding, verdict.receipt.request.binding)) {
    throw new Error("The publisher reused the printer binding");
  }
  const fact = {
    id: PORT,
    producer: PORT,
    generation: 1,
    version: verdict.receipt.request.inputVersion,
    subject,
    reference: draft.receipt.application,
    isPositive: true,
  };
  const frontier = { consumed: [{ fact }] };
  return { child, frontier, receipt: verdict.receipt };
}

test(
  "after a barrier and restart only the activated editor can start the pinned child, once",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { root, home } = daemon.place;
    expect(await barrier(daemon)).toMatchObject({
      attachment: ATTACHED,
      wrong: { ok: false },
      prepared: { ok: true },
      ready: { ok: true },
      fenced: { ok: true },
      applications: [],
    });
    {
      using _beforeTrigger = writer(root);
      expect(await send(daemon, START)).toMatchObject({ ok: false });
      expect(await send(daemon, RESUME)).toMatchObject({ ok: false });
      expect(await send(daemon, { action: "activate", ...NEXT })).toMatchObject({ ok: true });
    }
    using _writer = writer(root);
    expect(await send(daemon, { action: "links" })).toMatchObject({
      ok: true,
      reply: [{ state: "activated", epoch: 2 }],
    });
    expect(await send(daemon, { action: "show" })).toMatchObject({ reply: { cut: { phase: "waiting" } } });
    expect(await send(daemon, { ...START, epoch: 2 })).toMatchObject({ ok: false });
    expect(await send(daemon, { ...START, role: ROLE })).toMatchObject({ ok: false });
    expect(await ledger(home)).toEqual([]);
    await Bun.write(`${home}/release`, "print");
    const result = await send(daemon, RESUME);
    expect(result).toMatchObject({ ok: true });
    expect(await send(daemon, RESUME)).toEqual(result);
    expect(await send(daemon, { ...RESUME, trigger: "other" })).toMatchObject({ ok: false });
    const { child, frontier, receipt } = await results(daemon, "News");
    const link = { child, ...KEY, epoch: 2, state: "returned" };
    expect(result).toMatchObject({ reply: { child, state: "returned" } });
    expect(await send(daemon, { action: "links" })).toMatchObject({ ok: true, reply: [link] });
    expect(await send(daemon, { action: "show", id: child })).toMatchObject({
      ok: true,
      reply: { isSubtreeRetired: true },
    });
    expect(await send(daemon, { action: "cancel", id: child })).toMatchObject({ ok: false });
    expect(receipt.outcome).toBe("check.passed");
    const proofs = [{ id: "start", receipt }];
    const cut = { phase: "closed", disposition: "success", frontier, receipt, proofs };
    expect(await send(daemon, { action: "show" })).toMatchObject({ ok: true, reply: { cut } });
  },
  TIMEOUT_MS,
);

test(
  "the host can start a child but a successful print does not certify an oversized headline",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { root, home } = daemon.place;
    using _writer = writer(root);
    const headline = "News from the entire district";
    expect(await attach(daemon, headline)).toMatchObject(ATTACHED);
    await Bun.write(`${home}/release`, "print");
    const result = await send(daemon, START);
    expect(await send(daemon, START)).toEqual(result);
    const { child, frontier, receipt } = await results(daemon, headline);
    expect(result).toMatchObject({ ok: true, reply: { child, state: "returned" } });
    const link = { child, ...INITIAL, state: "returned" };
    expect(await send(daemon, { action: "links" })).toMatchObject({ ok: true, reply: [link] });
    expect(await send(daemon, { action: "show", id: child })).toMatchObject({
      ok: true,
      reply: { isSubtreeRetired: true },
    });
    expect(await send(daemon, { action: "cancel", id: child })).toMatchObject({ ok: false });
    expect(receipt.outcome).toBe("check.failed");
    const cut = { phase: "closed", disposition: "failure", frontier, receipt };
    expect(await send(daemon, { action: "show" })).toMatchObject({ ok: true, reply: { cut } });
  },
  TIMEOUT_MS,
);

test(
  "cancelling the parent retires a child between application and reply without publishing its sheet",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { root, home } = daemon.place;
    let child: string;
    {
      using _writer = writer(root);
      await attach(daemon, "News");
      const pending = send(daemon, START);
      const [draft] = await applied(home, 1);
      if (!draft) {
        throw new Error("Expected the printer to produce a sheet");
      }
      child = draft.receipt.request.run;
      expect(await send(daemon, { action: "cancel" })).toMatchObject({ ok: true });
      await pending;
    }
    await Bun.write(`${home}/release`, "late");
    {
      using _writer = writer(root);
      expect(await send(daemon, { action: "show" })).toMatchObject({
        ok: true,
        reply: { cut: { phase: "closed", invalidated: "cancelled", frontier: { consumed: [] } } },
      });
    }
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const row = new Endpoints(store).read(child);
    if (!row) {
      throw new Error("Lost the child launch");
    }
    const launch = await command(root, { op: "inspect", launchKey: row.key });
    expect(launch.status).toBe("settled");
    expect(new ReactionStore(store).read(child).cut).toMatchObject({
      phase: "closed",
      invalidated: "cancelled",
    });
    expect(await ledger(home)).toHaveLength(1);
  },
  TIMEOUT_MS,
);

test(
  "a lost writer after printing looks up the same sheet and the parent checks it once",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home, root } = daemon.place;
    let pending: Promise<unknown>;
    let original: string;
    {
      using _writer = writer(root);
      await attach(daemon, "News");
      pending = send(daemon, START).catch((error: unknown) => error);
      const [sheet] = await applied(home, 1);
      if (!sheet) {
        throw new Error("Missing native sheet");
      }
      original = sheet.receipt.application;
    }
    await pending;
    await Bun.write(`${home}/release`, "recover");
    using _writer = writer(root);
    expect(await send(daemon, START)).toMatchObject({ ok: true, reply: { state: "returned" } });
    const rows = await ledger(home);
    expect(rows).toHaveLength(EXPECTED_APPLICATIONS);
    expect(rows.find(({ receipt }) => receipt.request.action === "typeset")?.receipt.application).toBe(
      original,
    );
  },
  TIMEOUT_MS,
);
