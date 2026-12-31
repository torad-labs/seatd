import type { Fields, ProgramPlan } from "@seatd/program/reactions";
import { programStatus } from "./program-status.policy.ts";
import type { Admission, Binding, Cut, Journal, Receipt, Request } from "./reactions.policy.ts";
import { type Checker, progress } from "./reactions.service.ts";

interface Start {
  readonly plan: ProgramPlan;
  readonly input: string;
  readonly inputFields?: Fields;
  readonly run: string;
}
function launch(start: Start, launchId: string): Admission {
  const { plan, input, inputFields, run } = start;
  const binding: Binding = {
    launch: launchId,
    realm: { run, id: "local", revision: 1 },
    child: "outbox",
    generation: 1,
  };
  return {
    principal: "local-owner",
    launchKey: run,
    binding,
    input,
    ...(inputFields !== undefined && { inputFields }),
    version: 1,
    plan,
    objective: plan.objective,
  };
}

interface Reply {
  readonly status?: ReturnType<typeof programStatus>["status"];
  readonly cut: Cut;
  readonly dispatch?: Request;
}

interface DriveOptions {
  readonly binding: Binding;
  readonly isRecovery: boolean;
  readonly receipt?: Receipt;
  now(): number;
}

/** Publish an operation only to the caller that won its claim. Recovery never reacquires it. */
async function drive(journal: Journal, run: string, options: DriveOptions): Promise<Reply> {
  const deliveries: Request[] = [];
  const checker: Checker = {
    current: () => options.binding,
    send(request: Request): Promise<undefined> {
      deliveries.push(request);
      return Promise.resolve(undefined);
    },
    lookup(): Promise<Receipt | undefined> {
      return Promise.resolve(options.receipt);
    },
  };
  const { revision, cut } = journal.read(run);
  if (options.receipt && (!options.isRecovery || cut.phase !== "sent")) {
    journal.commit(run, revision, {
      input: { kind: "receipt", receipt: options.receipt },
      at: options.now(),
    });
  } else if (options.isRecovery && cut.phase === "sent") {
    await progress(journal, run, { checker, now: options.now });
  }
  async function next(): Promise<Reply> {
    const current = journal.read(run);
    if (current.cut.phase === "closed" || current.cut.phase === "sent") {
      const [dispatch] = deliveries;
      return { cut: current.cut, ...(dispatch && { dispatch }) };
    }
    await progress(journal, run, { checker, now: options.now });
    if (journal.read(run).revision === current.revision) {
      return { cut: current.cut, ...(current.cut.mode && programStatus(current.cut)) };
    }
    return await next();
  }
  return await next();
}

export type { Reply, Start };
export { drive, launch };
