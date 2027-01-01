import type { Fields, ProgramPlan, Ticket } from "@seatd/program/reactions";
import { isRecord } from "@seatd/program/schema";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { launch } from "../run/program.service.ts";
import type { Cut, Input, Receipt, Request } from "../run/reactions.types.ts";

const EXAMPLES_DIR = new URL("../../../../examples/programs/", import.meta.url);

function examplePath(fileName: string): string {
  return Bun.fileURLToPath(new URL(fileName, EXAMPLES_DIR));
}

function parseJsonRecord(text: string): Readonly<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error("Expected JSON object");
  }
  return parsed;
}

function requestPayload(request: Request | undefined): Readonly<Record<string, unknown>> {
  if (request === undefined) {
    return {};
  }
  const body = parseJsonRecord(request.payload);
  if (isRecord(body.arguments)) {
    return body.arguments;
  }
  return body;
}

function step(
  journal: ReactionStore,
  run: string,
  options: { readonly input: Input; readonly at?: number },
): Cut {
  const { revision } = journal.read(run);
  const next = journal.commit(run, revision, { input: options.input, at: options.at ?? 1 });
  if (next === undefined) {
    throw new Error(`Unexpected competing writer on ${run}`);
  }
  return next;
}

function attachmentProof(childId: string): NonNullable<Receipt["attachment"]> {
  return {
    isSettled: true,
    status: "success",
    reference: `ref:${childId}`,
    digest: `sha:${childId}`,
    epoch: 1,
    child: childId,
  };
}

function dispatchAndAnswer(
  journal: ReactionStore,
  run: string,
  options: { readonly outcome: string; readonly fields?: Fields; readonly at?: number },
): Request {
  const { binding } = journal.admission(run);
  const sent = step(journal, run, {
    input: { kind: "dispatch", binding },
    ...(options.at !== undefined && { at: options.at }),
  });
  const { request } = sent;
  if (request === undefined) {
    throw new Error(`Missing request for ${run} before ${options.outcome}`);
  }
  const rawChild = options.fields?.child;
  let application = `app:${options.outcome}`;
  let attachment: Receipt["attachment"];
  if (request.attachment !== undefined && typeof rawChild === "string") {
    application = rawChild;
    attachment = attachmentProof(rawChild);
  }
  step(journal, run, {
    input: {
      kind: "receipt",
      receipt: {
        request,
        application,
        outcome: options.outcome,
        ...(options.fields !== undefined && { fields: options.fields }),
        ...(request.ticket !== undefined && { served: request.ticket.revision }),
        ...(attachment !== undefined && { attachment }),
      },
    },
    ...(options.at !== undefined && { at: options.at }),
  });
  return request;
}

function pendingAwakeables(cut: Cut): readonly NonNullable<Cut["awakeables"]>[string][] {
  return Object.values(cut.awakeables ?? {}).filter((entry) => entry.status === "pending");
}

function admittedTestServices(
  plan: ProgramPlan,
  run: string,
): { readonly serviceTickets?: Readonly<Record<string, Ticket>>; readonly hasDottedServices?: true } {
  const serviceTickets: Record<string, Ticket> = {};
  for (const member of plan.caps ?? []) {
    if (member.kind === "service" && member.serviceId !== undefined) {
      serviceTickets[member.id] = {
        id: `ticket:${run}:${member.id}`,
        provider: member.serviceId,
        revision: member.snapshot ?? member.revision,
        client: member.namespace ?? member.id,
      };
    }
  }
  if (Object.keys(serviceTickets).length === 0) {
    return {};
  }
  const hasDottedServices = Object.keys(serviceTickets).some((id) => id.includes("."));
  return { serviceTickets, ...(hasDottedServices && { hasDottedServices: true as const }) };
}

function admitRun(
  store: WorkflowStore,
  plan: ProgramPlan,
  options: { readonly run: string; readonly input?: string; readonly inputFields?: Fields },
): ReactionStore {
  const journal = new ReactionStore(store);
  journal.admit(
    {
      ...launch(
        {
          plan,
          run: options.run,
          input: options.input ?? options.run,
          ...(options.inputFields !== undefined && { inputFields: options.inputFields }),
        },
        `launch:${options.run}`,
      ),
      ...admittedTestServices(plan, options.run),
    },
    0,
  );
  return journal;
}

function capDeniedPaths(plan: ProgramPlan, capId: string): readonly string[] {
  const capDef = plan.caps?.find((entry) => entry.id === capId);
  if (capDef === undefined || capDef.kind === "daemon-stream") {
    return [];
  }
  const confinement = capDef.endpoint?.confinement;
  if (confinement === undefined || confinement.provider !== "isolate") {
    return [];
  }
  return confinement.deniedPaths ?? [];
}

function capArgv(plan: ProgramPlan, capId: string): readonly string[] {
  const capDef = plan.caps?.find((entry) => entry.id === capId);
  if (capDef === undefined || capDef.kind === "daemon-stream") {
    return [];
  }
  return capDef.endpoint?.template.argv ?? [];
}

function keyedJobInput(options: {
  readonly seq: number;
  readonly event: "JobEnded" | "JobResults";
  readonly workId: string;
  readonly resultsDigest: string;
  readonly resultsState?: string;
}): Extract<Input, { kind: "keyed" }> {
  let suffix = "results";
  if (options.event === "JobEnded") {
    suffix = "ended";
  }
  const deliveryKey = `${options.workId}/${options.seq}:${suffix}`;
  const payload: Fields = {
    deliveryKey,
    workId: options.workId,
    resultsDigest: options.resultsDigest,
    ...(options.resultsState !== undefined && { resultsState: options.resultsState }),
  };
  return {
    kind: "keyed",
    eventId: `stream:job-feed:${options.seq}`,
    scope: "jobs",
    key: deliveryKey,
    event: options.event,
    payload,
  };
}

interface CoordinatorSubmittedSnapshot {
  readonly askAction: string | undefined;
  readonly waveAction: string | undefined;
  readonly waveBatch: Readonly<Record<string, unknown>>;
  readonly returnAction: string | undefined;
  readonly returnPayload: Readonly<Record<string, unknown>>;
  readonly submitAction: string | undefined;
  readonly submitGrantId: unknown;
}

function driveCoordinatorToSubmitted(
  journal: ReactionStore,
  run: string,
  options: { readonly earlyEvents?: readonly Extract<Input, { kind: "keyed" }>[] },
): CoordinatorSubmittedSnapshot {
  const askCut = step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, { outcome: "CapacityGranted", fields: { grantId: "grant-1", workers: 2 } });
  const waveCut = step(journal, run, { input: { kind: "reduce" } });
  const waveBatch = parseJsonRecord(String(requestPayload(waveCut.request).batch ?? "{}"));
  dispatchAndAnswer(journal, run, {
    outcome: "waveReturned",
    fields: { child: "wave-child-1", success: 2, loss: 0 },
  });
  const returnCut = step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, { outcome: "CapacityReturned", fields: {} });
  const submitCut = step(journal, run, { input: { kind: "reduce" } });
  const { binding } = journal.admission(run);
  const sentSubmit = step(journal, run, { input: { kind: "dispatch", binding } });
  if (sentSubmit.request === undefined) {
    throw new Error("Expected dispatched submitSummary request");
  }
  for (const early of options.earlyEvents ?? []) {
    step(journal, run, { input: early });
  }
  step(journal, run, {
    input: {
      kind: "receipt",
      receipt: {
        request: sentSubmit.request,
        application: "app:JobSubmitted",
        outcome: "JobSubmitted",
        fields: { workId: "work-A" },
      },
    },
  });
  return {
    askAction: askCut.request?.action,
    waveAction: waveCut.request?.action,
    waveBatch,
    returnAction: returnCut.request?.action,
    returnPayload: requestPayload(returnCut.request),
    submitAction: submitCut.request?.action,
    submitGrantId: submitCut.values?.grantId,
  };
}

export {
  admitRun,
  capArgv,
  capDeniedPaths,
  dispatchAndAnswer,
  driveCoordinatorToSubmitted,
  examplePath,
  keyedJobInput,
  parseJsonRecord,
  pendingAwakeables,
  requestPayload,
  step,
};
