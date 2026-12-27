import type { Fields } from "@seatd/program/reactions";
import type { Admission, Entry } from "../../run/reactions.types.ts";
import { type Decision, issuer, resolvePath } from "./causal.sqlite.ts";
import { project, select, type TapProfile } from "./tap-fields.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

interface Projection {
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

function attestation(
  admission: Admission,
  grant: TapProfile,
): (action: string, event: string, fields: Fields) => string | undefined {
  return (action: string, event: string, fields: Fields): string | undefined => {
    if (channelsFor(grant, issuer(admission, action), event, fields)?.length) {
      return textField(fields.servedCheckpoint);
    }
    return undefined;
  };
}

function projection(db: WorkflowStore["db"], run: string, grant: TapProfile): (entry: Entry) => Projection {
  if (!grant.fields.includes("operation.decision")) {
    return (entry: Entry): Projection => ({ fields: project(grant, entry) });
  }
  const admission = admissionFor(db, run);
  const attest = attestation(admission, grant);
  return (entry: Entry): Projection => {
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
    const path = resolvePath(db, run, entry, attest);
    if (path && "restriction" in path) {
      return { fields: redacted, restriction: path.restriction };
    }
    const { subject, suite, code, split } = fields;
    return {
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
  };
}

export { projection };
