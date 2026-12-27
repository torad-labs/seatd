import type { Fields } from "@seatd/program/reactions";
import type { Admission, Entry } from "../../run/reactions.types.ts";
import { type Decision, issuer, resolvePath } from "./causal.sqlite.ts";
import { GRANT_PREFIX } from "./tap-bindings.sqlite.ts";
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
  sources: readonly TapProfile[],
  suite: unknown,
): (action: string, event: string, fields: Fields) => string | undefined {
  return (action: string, event: string, fields: Fields): string | undefined => {
    const owner = issuer(admission, action);
    if (
      channelsFor(grant, owner, event, fields)?.length ||
      (fields.suite === suite && sources.some((source) => channelsFor(source, owner, event, fields)?.length))
    ) {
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
  // A verdict may refer to a different issuer's application. Only live host binding
  // grants for that suite can attest the linked choice; never forward their fields.
  const sources: TapProfile[] = [];
  if (grant.reader === "host" && grant.id.startsWith(GRANT_PREFIX)) {
    const rows = db
      .query<{ profile: string }, [string, string]>(
        "SELECT profile FROM tap_grants WHERE run=? AND subscriber GLOB ? AND revoked=0",
      )
      .all(run, `${GRANT_PREFIX}*`);
    for (const row of rows) {
      sources.push(JSON.parse(row.profile));
    }
  }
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
    const path = resolvePath(db, run, entry, attestation(admission, grant, sources, fields.suite));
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
