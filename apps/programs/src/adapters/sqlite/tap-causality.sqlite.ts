import type { Fields } from "@seatd/program/reactions";
import type { Admission, Entry, Receipt } from "../../run/reactions.types.ts";
import { type Decision, issuer, resolvePath, verdictOrigin } from "./causal.sqlite.ts";
import { project, select, type TapProfile } from "./tap-fields.sqlite.ts";
import { disputes, observationEntry } from "./tap-verdict.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

interface Projection {
  affectedLabels?: string[];
  fields: ReturnType<typeof project>;
  causality?: (Decision & { path: "subject" | "contributor" })[];
  restriction?: "restricted-effect" | "restricted-decision" | "restricted-report";
}

function textField(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

function withPath(choice: Decision, index: number): Decision & { path: "subject" | "contributor" } {
  if (index === 0) {
    return { ...choice, path: "subject" };
  }
  return { ...choice, path: "contributor" };
}

function admissionFor(db: WorkflowStore["db"], run: string): Admission {
  const row = db
    .query<{ admission: string }, [string]>("SELECT admission FROM reaction_runs WHERE run=?")
    .get(run);
  if (!row) {
    throw new Error("Missing observation admission");
  }
  const admission: Admission = JSON.parse(row.admission);
  return admission;
}

function channelsFor(
  grant: TapProfile,
  owner: string | undefined,
  event: string,
  fields: Fields,
): TapProfile["channels"] {
  return grant.channels?.filter(
    (channel) => channel.issuer === owner && channel.event === event && channel.suite === fields.suite,
  );
}

interface Report {
  fields: Fields;
  owner: string | undefined;
  channels: TapProfile["channels"];
  path: ReturnType<typeof resolvePath>;
}

function comparison(
  db: WorkflowStore["db"],
  entry: Entry,
  report: Report & { run: string; admission: Admission },
): { origin: string | undefined; affectedLabels: string[] } {
  const { run, admission, path, owner, channels, fields } = report;
  const restricted = path !== undefined && "restriction" in path;
  let origin: string | undefined;
  if (restricted && path.restriction !== "restricted-effect") {
    origin = verdictOrigin(db, run, entry);
  } else if (path !== undefined && !("restriction" in path)) {
    origin = path.operation;
  }
  let affectedLabels: string[] = [];
  if (
    origin !== undefined &&
    origin !== "" &&
    owner !== undefined &&
    owner !== "" &&
    channels &&
    typeof fields.subject === "string"
  ) {
    affectedLabels = disputes(db, entry, { run, admission, owner, origin, isRestricted: restricted });
  }
  return { origin, affectedLabels };
}

function publicReceipt(
  grant: TapProfile,
  entry: Entry,
  report: Omit<Report, "path"> & {
    path: Exclude<Report["path"], { restriction: string }>;
    request: Receipt["request"];
    affectedLabels: string[];
  },
): Projection {
  const { fields, request, channels, path, owner, affectedLabels } = report;
  const { subject, suite, code, split } = fields;
  return {
    ...(affectedLabels.length > 0 && { affectedLabels }),
    fields: select(grant, {
      ...project(
        grant,
        entry,
        channels?.some((channel) => channel.transfer),
      ),
      operation: path?.operation ?? request.operation,
      issuer: owner,
      version: request.inputVersion,
      subject: textField(subject),
      suite: textField(suite),
      code: textField(code),
      split,
    }),
    causality: path?.decisions.map(withPath) ?? [],
  };
}

function projection(db: WorkflowStore["db"], run: string, grant: TapProfile): (entry: Entry) => Projection {
  if (!grant.fields.includes("operation.decision")) {
    return (entry: Entry): Projection => ({ fields: project(grant, entry) });
  }
  const admission = admissionFor(db, run);
  return (committed: Entry): Projection => {
    const entry = observationEntry(committed);
    const { input, cut } = entry;
    if (input.kind !== "receipt") {
      return { fields: select(grant, { "input.kind": input.kind }) };
    }
    const { fields, request, outcome } = input.receipt;
    const redacted = select(grant, { "input.kind": "restricted" });
    if (!fields || cut.event !== outcome) {
      return { fields: redacted };
    }
    const owner = issuer(admission, request.action);
    const channels = channelsFor(grant, owner, outcome, fields);
    if (channels?.length === 0) {
      return { fields: redacted };
    }
    const path = resolvePath(db, run, entry);
    const { origin, affectedLabels } = comparison(db, entry, {
      run,
      admission,
      path,
      owner,
      channels,
      fields,
    });
    if (path && "restriction" in path && affectedLabels.length > 0) {
      // Only the already public address is released, never the denied verdict.
      return {
        affectedLabels,
        fields: select(grant, {
          "input.kind": "receipt",
          event: outcome,
          issuer: owner,
          suite: fields.suite,
          operation: origin,
          subject: fields.subject,
          version: request.inputVersion,
          split: "train",
        }),
      };
    }
    if (path && "restriction" in path) {
      return { fields: redacted, restriction: path.restriction };
    }
    return publicReceipt(grant, entry, { fields, request, channels, path, owner, affectedLabels });
  };
}

export { projection };
