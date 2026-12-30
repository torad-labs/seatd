import { readPrivateRecordSync } from "./private-record.adapter.ts";

const MAX_MCP_CONFIG_BYTES = 262_144;
/** What decoding puts in the place of bytes that are no UTF-8. */
const NOT_UTF8 = "\uFFFD";

function isMcpPlan(text: string): boolean {
  const plan: unknown = JSON.parse(text);
  return (
    typeof plan === "object" &&
    plan !== null &&
    "mcpServers" in plan &&
    typeof plan.mcpServers === "object" &&
    plan.mcpServers !== null &&
    !Array.isArray(plan.mcpServers)
  );
}

function refusal(reason: string): Error {
  return new Error(`seatd-pipe: MCP launch config: ${reason}`);
}

function readPlan(path: string): string {
  const read = readPrivateRecordSync(path, MAX_MCP_CONFIG_BYTES);
  if (read.kind !== "record") {
    throw refusal("not a readable owner-only regular file");
  }
  if (read.text.includes(NOT_UTF8)) {
    throw refusal("not valid UTF-8");
  }
  try {
    if (isMcpPlan(read.text)) {
      return read.text;
    }
  } catch (error: unknown) {
    // The parse error may quote credential-bearing file contents.
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  throw refusal("expected a JSON mcpServers map");
}

/** Preserves inline JSON operands and reads absolute file operands once at launch. */
function resolveMcpLaunchInputs(operands: readonly string[]): readonly string[] {
  return operands.map((operand) => {
    if (!operand.startsWith("/")) {
      return operand;
    }
    return readPlan(operand);
  });
}

/** The Desktop SDK normally supplies inline settings. Absolute references use
 * the same private-file checks as other launch records. Never log their data. */
function privateSettings(path: string): string | undefined {
  const file = readPrivateRecordSync(path, MAX_MCP_CONFIG_BYTES);
  if (file.kind === "record" && !file.text.includes(NOT_UTF8)) {
    return file.text;
  }
  return undefined;
}

export { privateSettings, resolveMcpLaunchInputs };
