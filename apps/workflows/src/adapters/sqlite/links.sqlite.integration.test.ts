import { expect, test } from "bun:test";
import { type CheckObjective, compileReactions, type ReactionPlan } from "@seatd/workflow/reactions";
import { wakeAt } from "./link-escrow.sqlite.ts";
import { type LinkCommand, Links } from "./links.sqlite.ts";
import { reactions } from "./reactions.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const base: CheckObjective = {
  action: "inspect",
  timeoutMs: 10_000,
  endpoint: {
    template: { id: "probe", argv: ["probe"], cwd: "/tmp", workspace: "shared", adapter: "test" },
    actions: ["inspect"],
    catalog: { adapter: "test", revision: "1" },
    cleanupMs: 100,
  },
};

function compile(name: string, objective: CheckObjective): ReactionPlan {
  return compileReactions(
    name,
    [
      { id: "start", when: "program.started", intent: "inspect" },
      { id: "accept", when: "check.passed", intent: "success" },
      { id: "reject", when: "check.failed", intent: "failure" },
      { id: "lost", when: "check.unknown", intent: "uncertain" },
      { id: "late", when: "check.expired", intent: "expired" },
    ],
    { objective },
  );
}

const leaf = compile("leaf", base);
const slot = { id: "parent", port: "left", trigger: "sample" };
const attach: LinkCommand = { ...slot, action: "attach", revision: 0, child: leaf };
const trigger: LinkCommand = { ...slot, action: "trigger", epoch: 1 };
const right: LinkCommand = { ...attach, port: "right" };
const reserveMs = 1000;

function branch(child: ReactionPlan, ...names: string[]): ReactionPlan {
  const nested = child.objective.extension;
  const ports = names.map((id) => ({
    id,
    child: child.objective,
    actions: ["inspect"],
    successor: "operator",
    reserveMs,
  }));
  return compile("branch", {
    ...base,
    timeoutMs: child.objective.timeoutMs * 2,
    requires: names.map((id) => ({ id, producer: id, generation: 1, after: [] })),
    extension: {
      ports,
      maxDepth: 1 + (nested?.maxDepth ?? 0),
      maxActions: names.length * (1 + (nested?.maxActions ?? 0)),
      maxChildren: names.length * (1 + (nested?.maxChildren ?? 0)),
      maxProposals: 1 + names.length * (1 + (nested?.maxProposals ?? 0)),
    },
  });
}

function start(db: WorkflowStore, id: string, plan: ReactionPlan, at = Date.now()): Links {
  reactions(db).admit(
    {
      principal: "host",
      launchKey: id,
      binding: { launch: id, realm: { run: id, id, revision: 1 }, child: id, generation: 1 },
      input: "sample",
      version: 1,
      plan,
      objective: plan.objective,
    },
    at,
  );
  return new Links(db);
}

test("a refused proposal is charged once, including after reopening the ledger", () => {
  using db = new WorkflowStore(":memory:");
  const links = start(db, slot.id, branch(leaf, slot.port));
  const changed = { ...attach, child: compile("other", { ...base, timeoutMs: 1 }) };
  expect(() => links.apply(changed, "host")).toThrow();
  expect(() => new Links(db).apply(changed, "host")).toThrow();
  const pinned = links.apply(attach, "host");
  expect(links.apply(attach, "host")).toEqual(pinned);
  expect(() => links.apply({ ...attach, trigger: "other" }, "host")).toThrow("budget");
  expect(links.list(slot.id)).toEqual([pinned]);
});

test("the parent revision fences proposals, not sibling triggers pinned against the same subject", () => {
  using db = new WorkflowStore(":memory:");
  const links = start(db, slot.id, branch(leaf, "left", "right"));
  const first = links.apply(attach, "host");
  expect(() => links.apply({ ...right, revision: 1 }, "host")).toThrow("stale");
  const second = links.apply(right, "host");
  links.apply({ ...trigger, port: "right" }, "host");
  const journal = reactions(db);
  const fact = {
    id: "right",
    producer: "right",
    generation: 1,
    subject: "sample",
    version: 1,
    reference: "proof",
    isPositive: true,
  };
  journal.capture(slot.id, { input: { kind: "observe", fact }, at: Date.now() });
  links.complete(second.child, "returned");
  expect(links.apply(attach, "host")).toEqual(first);
  expect(links.apply(trigger, "host")).toEqual({ ...first, state: "running" });
  expect(() => links.apply({ ...trigger, action: "prepare" }, "host")).toThrow();
  db.db.transaction(() => links.cancel(slot.id)).immediate();
  links.complete(first.child, "returned");
  links.cancel(slot.id);
  expect(links.pending()).toEqual([]);
  expect(links.read(slot.id, "left")?.state).toBe("cancelled");
  expect(links.read(slot.id, "right")?.state).toBe("returned");
});

function move(action: string, epoch = 1): LinkCommand {
  return { ...slot, action, epoch };
}

test("only the designated successor can cross the durable barrier and recover its start", () => {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-links.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing links database directory");
  }
  const path = `${directory}/workflows.sqlite`;
  try {
    {
      using db = new WorkflowStore(path);
      const links = start(db, slot.id, branch(leaf, "left"));
      expect(() => links.apply(attach, "operator")).toThrow();
      links.apply(attach, "host");
      expect(() => links.apply(move("barrier"), "host")).toThrow();
      links.apply(move("prepare"), "host");
      expect(() => links.apply(trigger, "host")).toThrow();
      expect(() => links.apply(move("ready"), "host")).toThrow();
      links.apply(move("ready"), "operator");
      expect(() => links.apply(move("activate", 2), "operator")).toThrow();
      expect(links.apply(move("barrier"), "host").state).toBe("fenced");
    }
    using db = new WorkflowStore(path);
    const links = new Links(db);
    expect(links.apply(move("barrier"), "host").epoch).toBe(2);
    expect(() => links.apply(trigger, "host")).toThrow();
    expect(() => links.apply(move("trigger", 2), "operator")).toThrow();
    expect(() => links.apply(move("activate", 2), "other")).toThrow();
    expect(links.apply(move("activate", 2), "operator").owner).toBe("operator");
    const command = move("trigger", 2);
    expect(() => links.apply(command, "host")).toThrow();
    expect(() => links.apply(trigger, "operator")).toThrow();
    const running = links.apply(command, "operator");
    expect(running.state).toBe("running");
    expect(new Links(db).apply(command, "operator")).toEqual(running);
    db.db.transaction(() => links.complete(running.child, "returned")).immediate();
    links.complete(running.child, "failed");
    expect(links.apply(command, "operator").state).toBe("returned");
    expect(links.pending()).toEqual([]);
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
});

test("deadline escrow includes time already spent waiting, cleanup and parent reserve", () => {
  using db = new WorkflowStore(":memory:");
  const root = branch(leaf, slot.port);
  const links = start(db, slot.id, root, Date.now() - base.timeoutMs);
  expect(() => links.apply(attach, "host")).toThrow("deadline");
  expect(links.pending()).toEqual([]);
});

test("nested escrow is not renewed by fresh IDs and closing an ancestor fences every descendant", () => {
  using db = new WorkflowStore(":memory:");
  const middle = branch(leaf, "left");
  const root = branch(middle, "left");
  const links = start(db, slot.id, root);
  const proposal = { ...attach, child: middle };
  const pinned = links.apply(proposal, "host");
  expect(pinned.escrow).toEqual({ children: 2, actions: 2, proposals: 2 });
  expect(() => links.apply({ ...proposal, trigger: "another" }, "host")).toThrow("Conflicting");
  expect(() => links.apply({ ...proposal, trigger: "again" }, "host")).toThrow("budget");
  links.apply(trigger, "host");
  start(db, pinned.child, middle);
  const nested = { ...attach, id: pinned.child };
  expect(() => links.apply({ ...nested, revision: 1 }, "host")).toThrow("stale");
  const grandchild = links.apply(nested, "host");
  expect(grandchild.deadline).toBeLessThan(pinned.deadline);
  links.cancel(slot.id);
  expect(() => links.apply({ ...trigger, id: pinned.child }, "host")).toThrow("ancestor");
  links.cancel(pinned.child);
  expect(links.pending()).toEqual([]);
});

test("a late trigger cannot start work after invalidation or replace a pinned plan", () => {
  using db = new WorkflowStore(":memory:");
  const links = start(db, slot.id, branch(leaf, "left"));
  links.apply(attach, "host");
  const changed = { ...attach, child: compile("different", base) };
  expect(() => links.apply(changed, "host")).toThrow("Conflicting");
  expect(() => links.apply({ ...trigger, trigger: "different" }, "host")).toThrow();
  reactions(db).capture(slot.id, {
    input: { kind: "invalidate", reason: "superseded", version: 2 },
    at: Date.now(),
  });
  expect(() => links.apply(trigger, "host")).toThrow("waiting");
  expect(links.read(slot.id, slot.port)?.state).toBe("attached");
});

test("competing schedulers cannot prepare over a start or leak a rolled-back completion", () => {
  using db = new WorkflowStore(":memory:");
  const first = start(db, slot.id, branch(leaf, "left"));
  const second = new Links(db);
  const pin = first.apply(attach, "host");
  expect(second.apply(trigger, "host").child).toBe(pin.child);
  expect(() => first.apply(move("prepare"), "host")).toThrow();
  expect(first.apply(trigger, "host").child).toBe(pin.child);
  const rollback = db.db.transaction(() => {
    first.complete(pin.child, "returned");
    throw new Error("Observation rejected");
  });
  expect(() => rollback.immediate()).toThrow("Observation rejected");
  expect(second.read(slot.id, slot.port)?.state).toBe("running");
  second.complete(pin.child, "failed");
  first.complete(pin.child, "returned");
  expect(first.read(slot.id, slot.port)?.state).toBe("failed");
});

test("a different role learns nothing about registration from a refused operation", () => {
  using db = new WorkflowStore(":memory:");
  const links = start(db, slot.id, branch(leaf, slot.port));
  const refused = "No matching attachment grant";
  expect(() => links.apply(move("ready"), "other")).toThrow(refused);
  links.apply(attach, "host");
  expect(() => links.apply(move("ready"), "other")).toThrow(refused);
  expect(() => links.apply({ ...move("ready"), trigger: "unknown" }, "operator")).toThrow(refused);
});

test("recovery retains a waiting child's own expiry instead of renewing the parent allowance", () => {
  const plan = branch(leaf, "grandchild");
  const started = Date.now() - plan.objective.timeoutMs;
  const ceiling = Date.now() + plan.objective.timeoutMs;
  expect(wakeAt(ceiling, { started, plan })).toBe(started + plan.objective.timeoutMs);
  expect(wakeAt(started, { started, plan })).toBe(started);
});
