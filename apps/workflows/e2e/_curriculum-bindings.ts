import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import type { History } from "../src/run/reactions.policy.ts";
import { attachExercise } from "./_curriculum-attachment.ts";
import { type Artifact, type Course, digest, Examiner, grade, manifest, probe, type Report, VALID_LOSS } from "./_curriculum-evidence.ts";

interface Frame {
  id: string;
  name: string;
  arguments: Record<string, string | number>;
}
interface Session {
  daemon: PlainDaemon;
  store: WorkflowStore;
  socket: string;
  sealed: string;
  reverse: boolean;
  id: string;
  config: Course;
  duplicate?: boolean;
  recycle?: boolean;
  wrongParent?: boolean;
}

function error(reason: string): never {
  throw new Error(reason);
}

function reply(outcome: string, fields: Record<string, string | number> = {}) {
  return { outcome, fields };
}

function checkpoint(prefix: string, generation: number, parent: string, operation: string, practice: string) {
  const bytes = JSON.stringify({ generation, parent, practice, operation });
  const artifact: Artifact = { checkpoint: prefix + generation, digest: digest(bytes), operation, generation, parent, practice };
  return { artifact, bytes };
}

function bindings(session: Session) {
  const { config, sealed, daemon, store, id } = session;
  const warmup = manifest("baseline", config.starters);
  const labels: number[] = [];
  const reports: Report[] = [];
  const history: History[] = [];
  const writes: string[] = [];
  const slots: number[] = [];
  const root = checkpoint(config.prefix, 0, "", "", "");
  let current = root.artifact;
  let gate: Examiner;
  let pending: Awaited<ReturnType<typeof attachExercise>> | undefined;
  let candidate: ReturnType<typeof checkpoint> | undefined;
  let practice = "";
  let expected = "";
  const saved = daemon.place.home + "/batch.json";
  let appliedBy = "";
  let verified = "";

  async function play(frame: Frame) {
    const index = labels.length;
    const trial = warmup[index];
    const observed = session.duplicate && index === warmup.length - 1 ? warmup[index - 1] : trial;
    if (!trial || !observed || frame.arguments.slot !== index || trial.id !== observed.id || !frame.id) {
      return reply("episode.invalid", { reason: "wrong slot" });
    }
    // The edge player uses the first visible match. Only the independently reloaded target earns a label.
    const path = daemon.place.home + "/starter-" + index + ".json";
    const target = digest(observed.subject);
    const other = digest([observed.id, "other"]);
    const rows = index === VALID_LOSS ? [other, target] : [target, other];
    const [correct] = config.interact
      ? await config.interact({ unit: observed.subject, subjects: [target], operation: frame.id, starter: index })
      : [rows[0] === target];
    if (typeof correct !== "boolean") return error("Missing starter evidence");
    const changed = rows.map((key) => ({ key, marked: key === (correct ? target : other) }));
    await Bun.write(path, JSON.stringify({ ticket: observed.id, trace: frame.id, changed }));
    const reopened: { ticket: string; trace: string; changed: unknown } = await Bun.file(path).json();
    if (reopened.ticket !== trial.id || reopened.trace !== frame.id) {
      return reply("episode.invalid", { reason: "unbound evidence" });
    }
    const allowed = rows.map((key) => ({ key, marked: key === target }));
    const label = Bun.deepEquals(reopened.changed, allowed) ? 1 : 0;
    labels.push(label);
    return reply("episode.finished", { next: labels.length, label, ref: digest([warmup, labels]) });
  }

  async function bench(frame: Frame) {
    if (frame.arguments.unit !== expected) error("Foreign practice unit");
    const unit = config.units[current.generation - 1] ?? error("Missing unit");
    const tasks = Array.from({ length: unit.size }, (_, n) => unit.name + "-" + n);
    const batch = manifest(expected, tasks);
    switch (frame.name) {
      case "reset":
        appliedBy = "";
        await Bun.write(saved, JSON.stringify(batch.map((item) => ({ id: item.id, value: "", source: item.subject }))));
        verified = "";
        return reply("baseline.ready");
      case "apply": {
        const records: { id: string; value: string; source: string }[] = await Bun.file(saved).json();
        if (config.interact) {
          const verifiedRows = await config.interact({
            unit: expected, subjects: records.map((row) => row.id), operation: frame.id,
          });
          if (verifiedRows.length !== batch.length || !verifiedRows.every(Boolean)) return error("Incomplete practice");
        }
        for (const record of records) {
          if (record.value !== "") error("Missing reset");
          record.value = digest([record.source, frame.id]);
        }
        await Bun.write(saved, JSON.stringify(records));
        appliedBy = frame.id;
        return reply("change.written");
      }
      case "recheck": {
        const applied: unknown = await Bun.file(saved).json();
        const required = batch.map((item) => ({ id: item.id, value: digest([item.subject, appliedBy]), source: item.subject }));
        if (!appliedBy || !Bun.deepEquals(required, applied)) {
          return error("Incomplete applied set");
        }
        verified = digest(applied);
        slots.push(batch.length);
        return reply("change.verified");
      }
      default:
        return error("Unknown bench action");
    }
  }


  async function assess(frame: Frame) {
    const update = candidate ?? error("No candidate");
    const publication = reactions(store).history(id).entries.findLast(
      ({ input }) => input.kind === "receipt" && input.receipt.outcome === "checkpoint.published",
    )?.input;
    if (publication?.kind !== "receipt" || frame.arguments.candidate !== update.artifact.digest ||
      publication.receipt.fields?.candidate !== frame.arguments.candidate ||
      !gate.admit(update.artifact, { practice, operation: publication.receipt.application, bytes: update.bytes })) {
      return reply("exam.incomplete", { reason: "unverified lineage" });
    }
    const table: Course["measures"] = await Bun.file(sealed + "/exam.json").json();
    const sample = table[update.artifact.generation - 2] ?? error("No held-out coverage");
    const report = probe(update.artifact.checkpoint, sample);
    reports.push(report);
    const result = grade(report, update.artifact.checkpoint);
    if (result === "incomplete") return reply("exam.incomplete", { reason: "coverage" });
    current = update.artifact;
    candidate = undefined;
    practice = "";
    return reply("exam." + result, { checkpoint: current.checkpoint });
  }

  async function receive(route: string, frame: Frame) {
    const { arguments: args } = frame;
    if (route === "bench") return bench(frame);
    switch (route + "." + frame.name) {
      case "publisher.accept":
        if (!verified) error("No verified practice");
        return { outcome: "check.passed" };
      case "world.play":
        return play(frame);
      case "trainer.seed":
        if (labels.length !== warmup.length || args.ref !== digest([warmup, labels]) || current.generation !== 0) {
          return error("Missing seed evidence");
        }
        current = checkpoint(config.prefix, 1, current.digest, frame.id, String(args.ref)).artifact;
        gate = new Examiner(current, root.artifact);
        return reply("student.ready", { checkpoint: current.checkpoint });
      case "student.writeGym": {
        if (args.checkpoint !== current.checkpoint || Object.keys(args).length !== 1) error("Excess student input");
        const lesson = config.units[current.generation - 1] ?? error("No practice left");
        expected = JSON.stringify(lesson);
        writes.push(current.checkpoint);
        return reply("gym.proposed", { unit: expected });
      }
      case "builder.attach": {
        if (args.unit !== expected || !expected) return reply("gym.refused", { reason: "unknown unit" });
        pending = await attachExercise({ ...session, unit: expected, operation: frame.id });
        return reply("gym.attached", { child: pending.child });
      }
      case "world.practice": {
        if (!pending || pending.child !== args.child) return error("Wrong attachment");
        const result = await pending.practice();
        if (pending.child !== result.child || !verified) error("Unsettled attachment");
        pending = undefined;
        history.push(result.history);
        practice = digest([result.ref, verified, current.digest]);
        return reply("practice.completed", { ref: practice });
      }
      case "trainer.learn": {
        if (!practice || args.ref !== practice) error("Missing practice");
        candidate = checkpoint(config.prefix, current.generation + 1, current.digest, "jsonl:" + frame.id, practice);
        if (session.wrongParent && current.generation > 1) {
          candidate = checkpoint(config.prefix, current.generation + 1, root.artifact.digest, "jsonl:" + frame.id, practice);
        }
        if (session.recycle && current.generation > 1) {
          candidate = { artifact: { ...candidate.artifact, digest: root.artifact.digest }, bytes: root.bytes };
        }
        return reply("checkpoint.published", { candidate: candidate.artifact.digest });
      }
      case "examiner.examine":
        return await assess(frame);
      default:
        return error("Unknown binding " + route + "." + frame.name);
    }
  }

  return {
    labels, reports, history, writes, slots,
    async fetch(request: Request) {
      const frame: Frame = await request.json();
      const result = await receive(new URL(request.url).pathname.slice(1), frame);
      return Response.json({ id: frame.id, ...result });
    },
  };
}

export { bindings, type Session };
