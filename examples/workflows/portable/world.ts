// The same two switch operations can run locally or one at a time over the managed pipe.
interface Delivery extends Payload {
  readonly id: string;
  readonly name: string;
}

interface Payload {
  readonly subject: string;
  readonly arguments: { lamp?: string; subject?: string; epoch?: string; observationVersion?: string };
}

interface Result {
  readonly outcome: string;
  readonly fields: Readonly<Record<string, string | boolean>>;
}

const isLesson=Bun.argv.includes("--lesson");

class Lamp {
  private lit = false;
  private revision = 0;
  private epoch = "";
  private subject = "";
  private limit = 0;

  private reset(subject: string): Result {
    const trial: { seed: string; maxSteps: number } = JSON.parse(subject);
    this.subject = subject;
    this.limit = trial.maxSteps;
    this.lit = trial.seed === "on";
    this.epoch = crypto.randomUUID();
    this.revision = 0;
    return { outcome: "ready", fields: { ...(isLesson && {goalAlreadyMet:false}),epoch: this.epoch, observationVersion: String(this.revision) } };
  }

  private toggle(): Result {
    this.lit = !this.lit;
    this.revision += 1;
    const observationVersion = String(this.revision);
    if (this.revision < this.limit) {
      return { outcome: "advanced", fields: { ...(isLesson && {epoch:this.epoch}),observationVersion } };
    }
    const evidence = JSON.stringify({ subject: this.subject, lit: this.lit });
    const {epoch}=this;
    this.epoch = "";
    return { outcome: "closed", fields: { ...(isLesson && {epoch}), observationVersion, evidence, end: "terminated" } };
  }

  apply(action: string, { subject, arguments: args }: Payload): Result {
    if (action === "inspect" && args.lamp === subject) {
      return { outcome: "measured", fields: { lit: this.lit } };
    }
    if (args.subject !== subject) {
      throw new Error("Expected the admitted trial");
    }
    if (action === "reset") {
      return this.reset(subject);
    }
    if (action === "episode") {
      this.reset(subject);
      let result = this.toggle();
      while (result.outcome === "advanced") {
        result = this.toggle();
      }
      return result;
    }
    if (
      action !== "step" ||
      this.subject !== subject ||
      this.epoch === "" ||
      this.epoch !== args.epoch ||
      String(this.revision) !== args.observationVersion
    ) {
      return { outcome: "interrupted", fields: {} };
    }
    return this.toggle();
  }
}

const lamp = new Lamp();
for await (const line of console) {
  const message: Delivery = JSON.parse(line);
  const result = lamp.apply(message.name, message);
  await Bun.stdout.write(JSON.stringify({ id: message.id, ...result }) + "\n");
}

export {};
