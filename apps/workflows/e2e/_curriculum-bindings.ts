import { type Artifact, grade, type Report } from "../../../examples/programs/curriculum-examiner.ts";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import type { History } from "../src/run/reactions.policy.ts";
import { buildProposal } from "./_curriculum-attachment.ts";
import { exam } from "./_curriculum-browser.ts";
import { type Course, digest } from "./_curriculum-evidence.ts";
import { Lineage } from "./_curriculum-lineage.ts";
import { practiced } from "./_curriculum-practice.ts";
import { error, type Frame, type Reply, reply, World } from "./_curriculum-world.ts";

interface Session {
  daemon: PlainDaemon;
  store: WorkflowStore;
  socket: string;
  sealed: string;
  shouldReverse: boolean;
  id: string;
  config: Course;
  shouldDuplicate?: boolean | undefined;
  shouldRecycle?: boolean | undefined;
  hasWrongParent?: boolean | undefined;
}

function checkpoint(
  prefix: string,
  { generation, parent, operation, practice, strategy }: Omit<Artifact, "checkpoint" | "digest">,
): { artifact: Artifact; bytes: string } {
  const bytes = JSON.stringify({ generation, parent, practice, operation, strategy });
  const artifact: Artifact = {
    checkpoint: `${prefix}${generation}`,
    digest: digest(bytes),
    strategy,
    operation,
    generation,
    parent,
    practice,
  };
  return { artifact, bytes };
}

class Providers {
  readonly reports: Report[] = [];
  readonly history: History[] = [];
  readonly writes: string[] = [];
  readonly world: World;
  private readonly session: Session;
  private readonly root: ReturnType<typeof checkpoint>;
  private current: Artifact;
  private applied = "";
  private candidate: ReturnType<typeof checkpoint> | undefined;
  private practice = "";

  constructor(session: Session) {
    this.session = session;
    const { config, daemon } = session;
    this.world = new World(daemon.place.home, config);
    this.root = checkpoint(config.prefix, {
      generation: 0,
      parent: "",
      operation: "",
      practice: "",
      strategy: "label",
    });
    this.current = this.root.artifact;
  }

  private async assess(frame: Frame): Promise<Reply> {
    const { candidate, reports } = this;
    const { store, id, sealed } = this.session;
    const update = candidate ?? error("No candidate");
    const { entries } = reactions(store).history(id);
    const practice = entries.findLast(
      ({ input }) =>
        input.kind === "receipt" &&
        input.receipt.request.action === "world.practice" &&
        input.receipt.outcome === "practice.completed",
    )?.input;
    const publication = entries.findLast(
      ({ input }) => input.kind === "receipt" && input.receipt.outcome === "checkpoint.published",
    )?.input;
    if (
      publication?.kind !== "receipt" ||
      publication.receipt.request.action !== "trainer.learn" ||
      typeof publication.receipt.fields?.candidate !== "string" ||
      typeof frame.arguments.candidate !== "string" ||
      practice?.kind !== "receipt" ||
      typeof practice.receipt.fields?.ref !== "string" ||
      !new Lineage(sealed, id).admit(update, {
        practice: practice.receipt.fields.ref,
        operation: publication.receipt.application,
        published: publication.receipt.fields.candidate,
        requested: frame.arguments.candidate,
      })
    ) {
      return reply("exam.incomplete", { reason: "unverified lineage" });
    }
    const admitted = new Lineage(sealed, id).read(update.artifact.generation);
    const policy: { strategy: string } = JSON.parse(admitted.bytes);
    const sample = policy.strategy;
    if (
      admitted.artifact.checkpoint !== update.artifact.checkpoint ||
      digest(admitted.bytes) !== frame.arguments.candidate ||
      (sample !== "identity" && sample !== "locator" && sample !== "label")
    ) {
      return reply("exam.incomplete", { reason: "unmatched serving artifact" });
    }
    const specification: { run: string; coverage: number } = await Bun.file(`${sealed}/exam.json`).json();
    const report = await exam(sealed, admitted.artifact.checkpoint, sample);
    if (id !== specification.run || report.evaluated !== specification.coverage) {
      return reply("exam.incomplete", { reason: "wrong assessment population" });
    }
    reports.push(report);
    const result = grade(report, update.artifact.checkpoint);
    if (result === "incomplete") {
      return reply("exam.incomplete", { reason: "coverage" });
    }
    this.current = admitted.artifact;
    this.candidate = undefined;
    this.practice = "";
    return reply(`exam.${result}`, { checkpoint: this.current.checkpoint });
  }

  private practiceGym({ child, result }: Frame["arguments"]): Reply {
    const { store, id } = this.session;
    if (typeof child !== "string") {
      return error("Missing child reference");
    }
    const link = new Links(store).parent(child);
    const row = new Endpoints(store).read(child);
    const journal = reactions(store);
    if (
      link?.id !== id ||
      !link.continuation ||
      link.state !== "returned" ||
      !row?.settled ||
      row.fault !== undefined ||
      journal.read(child).cut.disposition !== "success" ||
      this.world.verified.length === 0 ||
      result !== this.world.verified ||
      link.result?.value !== result ||
      this.history.some((entry) => entry.admission.run === child)
    ) {
      return error("Unsettled or repeated attachment");
    }
    const history = journal.history(child);
    const actions = history.entries.flatMap(({ input }) => {
      if (input.kind === "receipt") {
        return [input.receipt.request.action];
      }
      return [];
    });
    if (!Bun.deepEquals(actions, ["reset", "apply", "recheck"])) {
      return error("Incomplete drill");
    }
    const mutation = history.entries.find(
      ({ input }) => input.kind === "receipt" && input.receipt.request.action === "apply",
    )?.input;
    if (mutation?.kind !== "receipt" || !mutation.receipt.application.startsWith("jsonl:")) {
      return error("Missing native practice operation");
    }
    this.applied = mutation.receipt.application.slice("jsonl:".length);
    this.history.push(history);
    this.practice = digest([digest(history), this.world.verified, this.current.digest]);
    return reply("practice.completed", { ref: this.practice });
  }

  private async learn(frame: Frame): Promise<Reply> {
    const { practice, session, current, root } = this;
    if (practice.length === 0 || frame.arguments.ref !== practice) {
      error("Missing practice");
    }
    let parent = current.digest;
    if (session.hasWrongParent === true && current.generation > 1) {
      parent = root.artifact.digest;
    }
    this.candidate = checkpoint(session.config.prefix, {
      generation: current.generation + 1,
      strategy: await practiced(session.daemon.place.home, this.world.verified, this.applied),
      parent,
      operation: `jsonl:${frame.id}`,
      practice,
    });
    if (session.shouldRecycle === true && current.generation > 1) {
      this.candidate = {
        artifact: { ...this.candidate.artifact, digest: root.artifact.digest },
        bytes: root.bytes,
      };
    }
    return reply("checkpoint.published", { candidate: this.candidate.artifact.digest });
  }

  private seed(frame: Frame): Reply {
    const { arguments: args } = frame;
    if (!this.world.completed(args.ref) || this.current.generation !== 0) {
      return error("Missing seed evidence");
    }
    const seed = checkpoint(this.session.config.prefix, {
      generation: 1,
      strategy: "label",
      parent: this.current.digest,
      operation: frame.id,
      practice: String(args.ref),
    });
    this.current = seed.artifact;
    new Lineage(this.session.sealed, this.session.id).begin(this.root, seed);
    return reply("student.ready", { checkpoint: this.current.checkpoint });
  }
  private write(args: Frame["arguments"]): Reply {
    const {
      current,
      writes,
      session: { config },
    } = this;
    if (args.checkpoint !== current.checkpoint || Object.keys(args).length !== 1) {
      error("Excess student input");
    }
    const lesson = config.units[current.generation - 1] ?? error("No practice left");
    this.world.expected = JSON.stringify(lesson);
    writes.push(current.checkpoint);
    return reply("gym.proposed", { unit: this.world.expected });
  }

  private async build(frame: Frame): Promise<Reply> {
    const { arguments: args } = frame;
    const { expected } = this.world;
    if (args.unit !== expected || !expected) {
      return reply("gym.refused", { reason: "unknown unit" });
    }
    const artifactId = await buildProposal(
      { ...this.session, unit: expected, operation: frame.id },
      this.session.id,
    );
    return reply("proposal.written", { artifactId });
  }

  private receive(route: string, frame: Frame): Reply | Promise<Reply> {
    if (route === "bench") {
      return this.world.bench(frame, this.current.generation);
    }
    switch (`${route}.${frame.name}`) {
      case "world.play":
        return this.world.play(frame, this.session.shouldDuplicate);
      case "trainer.seed":
        return this.seed(frame);
      case "student.writeGym":
        return this.write(frame.arguments);
      case "builder.write":
        return this.build(frame);
      case "world.practice":
        return this.practiceGym(frame.arguments);
      case "trainer.learn":
        return this.learn(frame);
      case "examiner.examine":
        return this.assess(frame);
      default:
        return error(`Unknown binding ${route}.${frame.name}`);
    }
  }
  async fetch(request: Request): Promise<Response> {
    const frame: Frame = await request.json();
    const result = await this.receive(new URL(request.url).pathname.slice(1), frame);
    return Response.json({ id: frame.id, ...result });
  }
}
interface Bindings {
  labels: number[];
  reports: Report[];
  history: History[];
  writes: string[];
  slots: number[];
  fetch(request: Request): Promise<Response>;
}

function bindings(session: Session): Bindings {
  const providers = new Providers(session);
  const {
    reports,
    history,
    writes,
    world: { labels, slots },
  } = providers;
  return {
    reports,
    history,
    writes,
    labels,
    slots,
    fetch: (request: Request): Promise<Response> => providers.fetch(request),
  };
}

export { bindings, type Session };
