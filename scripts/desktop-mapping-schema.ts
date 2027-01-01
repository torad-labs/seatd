// Compile only data. Free-form documentation, references and evidence never become code.
type Data = Record<string, unknown>;

const VALID_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/u;

function isRecord(value: unknown): value is Data {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function object(value: unknown): Data {
  if (!isRecord(value)) {
    throw new Error("Expected a JSON object");
  }
  return value;
}

function name(value: unknown): string {
  if (
    typeof value !== "string" ||
    !VALID_NAME.test(value) ||
    value.split(".").some((part) => part === "prototype" || Object.hasOwn(Object.prototype, part))
  ) {
    throw new Error("Invalid operation name");
  }
  return value;
}

function exact(record: Data, keys: readonly string[]): void {
  if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key))) {
    throw new Error("Unexpected mapping fields");
  }
}

interface Row {
  readonly id: string;
  readonly source: Data;
  readonly intent: string;
  readonly projection: Data;
}

function checkProjection(id: string, projection: Data): void {
  const keys = ["mode", "mechanism", "references", "evidence"];
  if (Object.hasOwn(projection, "copy")) {
    keys.push("copy");
  }
  if (id.startsWith("desktop/controls/out/") && Object.hasOwn(projection, "command")) {
    keys.push("command");
  }
  if (id === "desktop/frames/in/command_lifecycle") {
    keys.push("states");
  }
  if (id === "desktop/frames/out/user") {
    keys.push("priorities");
  }
  exact(projection, keys);
}

function inventory(input: unknown): Map<string, Row> {
  if (!Array.isArray(input)) {
    throw new Error("Missing operation inventory");
  }
  const rows = new Map<string, Row>();
  for (const entry of input) {
    const record = object(entry);
    const { id, intent } = record;
    if (typeof id !== "string" || typeof intent !== "string" || rows.has(id)) {
      throw new Error("Invalid or duplicate row");
    }
    if (id.startsWith("desktop/") && object(record.operation).type !== intent) {
      throw new Error("Operation type and intent disagree");
    }
    const source = object(record.source);
    const projection = object(record.projection);
    checkProjection(id, projection);
    rows.set(id, { id, source, intent, projection });
  }
  return rows;
}

function vocabulary(rows: Map<string, Row>, direction: "out" | "in"): Map<string, string> {
  const prefix = `desktop/controls/${direction}/`;
  const result = new Map<string, string>();
  const intents = new Set<string>();
  for (const row of [...rows.values()].filter(({ id }) => id.startsWith(prefix))) {
    const key = name(row.source.name);
    const intent = name(row.intent);
    const expected = { out: "Desktop → CLI", in: "CLI → Desktop" }[direction];
    if (
      key.includes(".") ||
      row.id !== prefix + key ||
      row.source.group !== "controls" ||
      row.source.direction !== expected ||
      intents.has(intent)
    ) {
      throw new Error("Invalid control identity");
    }
    result.set(key, intent);
    intents.add(intent);
  }
  return result;
}

// The endpoint types fix the only permissible origin of each field. The
// catalog can neither redirect a reply address nor supply literal outcomes.
function copies(row: Row | undefined, intent: string, schema: Record<string, string>): Data {
  if (!row || row.intent !== intent) {
    throw new Error("Missing operation or changed provenance");
  }
  const fields = object(row.projection.copy);
  exact(fields, Object.keys(schema));
  for (const [target, source] of Object.entries(schema)) {
    if (fields[target] !== source) {
      throw new Error(`Invalid copy for ${row.id}.${target}`);
    }
    if (row.source.group === "controls") {
      let wire = target;
      if (row.source.direction === "Desktop → CLI") {
        wire = source;
      }
      if (!(Array.isArray(row.source.fields) && row.source.fields.includes(wire))) {
        throw new Error("Unknown wire field");
      }
    }
  }
  return fields;
}

const simple = ["hooks", "version", "settings", "usage", "context", "status"];
const payloads = ["open", "replaceTools", "waiting", "close", "interrupt"];
const addressed = ["stopTask", "withdraw", "queueUpdate"];
const commandKinds = new Set([...simple, ...payloads, ...addressed, "selectModel", "taskOutput"]);

function projectRow(row: Row, kind: string): string {
  if (kind === "selectModel") {
    return "modelRequest(id, request)";
  }
  if (kind === "taskOutput") {
    return "taskRequest(id, request)";
  }
  if (addressed.includes(kind)) {
    let target = "message_uuid";
    if (kind === "stopTask") {
      target = "task_id";
    }
    const fields = copies(row, row.intent, { target });
    return `{ kind: ${JSON.stringify(kind)}, id, target: request.${fields.target} }`;
  }
  return `{ kind: ${JSON.stringify(kind)}, id }`;
}

function cases(desktop: Map<string, Row>): string {
  const remaining = new Set(commandKinds);
  const lines: string[] = [];
  for (const row of desktop.values()) {
    const { command } = row.projection;
    if (command !== undefined) {
      if (typeof command !== "string" || !remaining.delete(command)) {
        throw new Error("Invalid or duplicate projected operation");
      }
      lines.push(
        `    case ${JSON.stringify(name(row.intent))}:`,
        `      return ${projectRow(row, command)};`,
      );
    }
  }
  if (remaining.size > 0) {
    throw new Error("Missing projected operation");
  }
  return lines.join("\n");
}

function lifecycle(desktop: Map<string, Row>): string {
  const row = desktop.get("desktop/frames/in/command_lifecycle");
  if (
    row?.intent !== "input.lifecycle" ||
    row.source.direction !== "CLI → Desktop" ||
    row.source.name !== "command_lifecycle" ||
    row.source.group !== "frames"
  ) {
    throw new Error("Invalid lifecycle source");
  }
  const { fields, values } = row.source;
  if (
    !(
      Array.isArray(fields) &&
      ["command_uuid", "session_id", "state", "type"].every((field) => fields.includes(field))
    )
  ) {
    throw new Error("Missing lifecycle address");
  }
  const states = object(row.projection.states);
  exact(states, ["pendingInput", "ownerRead", "pickup"]);
  const lines: string[] = [];
  for (const [kind, state] of Object.entries(states)) {
    if (!(Array.isArray(values) && values.includes(state) && (state === "queued" || state === "started"))) {
      throw new Error("Invalid lifecycle state");
    }
    lines.push(`  ${kind}: ${JSON.stringify(state)},`);
  }
  return lines.join("\n");
}

function priorities(desktop: Map<string, Row>): Data {
  const row = desktop.get("desktop/frames/out/user");
  if (
    row?.intent !== "input.submit" ||
    row.source.group !== "frames" ||
    row.source.direction !== "Desktop → CLI" ||
    row.source.name !== "user"
  ) {
    throw new Error("Invalid user frame source");
  }
  const { fields } = row.source;
  if (
    !(
      Array.isArray(fields) &&
      ["uuid", "message.content", "priority", "send_now", "origin"].every((field) => fields.includes(field))
    )
  ) {
    throw new Error("Missing user frame fields");
  }
  const routes = object(row.projection.priorities);
  exact(routes, ["default", "now", "next", "later", "sendNow"]);
  for (const kind of Object.values(routes)) {
    if (!(typeof kind === "string" && ["submit", "defer", "steer"].includes(kind))) {
      throw new Error("Invalid input operation");
    }
  }
  return routes;
}

export { cases, copies, type Data, inventory, lifecycle, name, object, priorities, type Row, vocabulary };
