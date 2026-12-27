import { type Course, digest, manifest, VALID_LOSS } from "./_curriculum-evidence.ts";

import { demonstrate, select } from "./_curriculum-practice.ts";

interface Frame {
  id: string;
  name: string;
  arguments: Record<string, string | number>;
}

function error(reason: string): never {
  throw new Error(reason);
}

interface Reply {
  outcome: string;
  fields?: Record<string, string | number>;
}

function reply(outcome: string, fields: Record<string, string | number> = {}): Reply {
  return { outcome, fields };
}

interface RecordRow {
  id: string;
  value: string;
  source: string;
}

type Batch = ReturnType<typeof manifest>;

class World {
  readonly labels: number[] = [];
  readonly slots: number[] = [];
  verified = "";
  expected = "";
  private appliedBy = "";
  private sample = "";
  private readonly saved: string;
  private readonly home: string;
  private readonly config: Course;
  private readonly warmup: Batch;

  constructor(home: string, config: Course) {
    this.home = home;
    this.saved = `${home}/batch.json`;
    this.config = config;
    this.warmup = manifest("baseline", config.starters);
  }

  completed(ref: string | number | undefined): boolean {
    const { labels, warmup } = this;
    return labels.length === warmup.length && ref === digest([warmup, labels]);
  }

  private async select(
    rows: string[],
    {
      subject,
      target,
      other,
      operation,
      index,
    }: { subject: string; target: string; other: string; operation: string; index: number },
  ): Promise<string | undefined> {
    const { config } = this;
    if (!config.interact) {
      return rows[0];
    }
    const [correct] = await config.interact({ unit: subject, subjects: [target], operation, starter: index });
    if (typeof correct !== "boolean") {
      return error("Missing starter evidence");
    }
    if (correct) {
      return target;
    }
    return other;
  }

  async play(frame: Frame, shouldDuplicate: boolean | undefined): Promise<Reply> {
    const { labels, warmup, home } = this;
    const index = labels.length;
    const trial = warmup[index];
    let observed = trial;
    if (shouldDuplicate === true && index === warmup.length - 1) {
      observed = warmup[index - 1];
    }
    if (!(trial && observed) || frame.arguments.slot !== index || trial.id !== observed.id || !frame.id) {
      return reply("episode.invalid", { reason: "wrong slot" });
    }
    // The edge player uses the first visible match. Only the independently reloaded target earns a label.
    const path = `${home}/starter-${index}.json`;
    const target = digest(observed.subject);
    const other = digest([observed.id, "other"]);
    const rows = [target, other];
    if (index === VALID_LOSS) {
      rows.reverse();
    }

    const selected = await this.select(rows, {
      subject: observed.subject,
      target,
      other,
      operation: frame.id,
      index,
    });
    const changed = rows.map((key) => ({ key, marked: key === selected }));
    await Bun.write(path, JSON.stringify({ ticket: observed.id, trace: frame.id, changed }));
    const reopened: { ticket: string; trace: string; changed: unknown } = await Bun.file(path).json();
    if (reopened.ticket !== trial.id || reopened.trace !== frame.id) {
      return reply("episode.invalid", { reason: "unbound evidence" });
    }
    const allowed = rows.map((key) => ({ key, marked: key === target }));
    const label = Number(Bun.deepEquals(reopened.changed, allowed));
    labels.push(label);
    return reply("episode.finished", { next: labels.length, label, ref: digest([warmup, labels]) });
  }

  private async apply(operation: string, unit: Course["units"][number]): Promise<Reply> {
    const { saved, config, expected } = this;
    const records: RecordRow[] = await Bun.file(saved).json();
    if (config.interact) {
      const verifiedRows = await config.interact({
        unit: expected,
        subjects: records.map((row) => row.id),
        operation,
      });
      if (verifiedRows.length !== unit.size || !verifiedRows.every(Boolean)) {
        error("Incomplete practice");
      }
    }
    const practice = await demonstrate(
      this.home,
      operation,
      unit,
      records.map((record) => record.id),
    );
    select(practice);
    this.sample = digest(practice);
    for (const record of records) {
      if (record.value !== "") {
        error("Missing reset");
      }
      record.value = digest([record.source, operation]);
    }
    await Bun.write(saved, JSON.stringify(records));
    this.appliedBy = operation;
    return reply("change.written");
  }

  private async recheck(batch: Batch): Promise<Reply> {
    const { saved, appliedBy, slots } = this;
    const applied: unknown = await Bun.file(saved).json();
    const required = batch.map((slot) => ({
      id: slot.id,
      value: digest([slot.subject, appliedBy]),
      source: slot.subject,
    }));
    if (!(appliedBy.length > 0 && Bun.deepEquals(required, applied))) {
      return error("Incomplete applied set");
    }
    if (this.sample.length === 0) {
      return error("Missing practice browser capture");
    }
    this.verified = this.sample;
    slots.push(batch.length);
    return reply("change.verified", { verified: this.verified });
  }

  async bench(frame: Frame, generation: number): Promise<Reply> {
    const { expected, config, saved } = this;
    if (frame.arguments.unit !== expected) {
      error("Foreign practice unit");
    }
    const unit = config.units[generation - 1] ?? error("Missing unit");
    const tasks = Array.from({ length: unit.size }, (_, n) => `${unit.name}-${n}`);
    const batch = manifest(expected, tasks);
    switch (frame.name) {
      case "reset":
        this.appliedBy = "";
        this.sample = "";
        await Bun.write(
          saved,
          JSON.stringify(batch.map((slot) => ({ id: slot.id, value: "", source: slot.subject }))),
        );
        this.verified = "";
        return reply("baseline.ready");

      case "apply":
        return this.apply(frame.id, unit);
      case "recheck":
        return this.recheck(batch);
      default:
        return error("Unknown bench action");
    }
  }
}

export { error, type Frame, type Reply, reply, World };
