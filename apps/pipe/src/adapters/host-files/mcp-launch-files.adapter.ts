import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

const GROUP_AND_OTHER_BITS = 0o100;
const MAX_MCP_CONFIG_BYTES = 262_144;

function readPrivateMcpConfig(path: string): string {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const fd = openSync(path, O_RDONLY + O_NOFOLLOW + O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.uid !== process.getuid?.() || stats.mode % GROUP_AND_OTHER_BITS !== 0) {
      throw new Error("the MCP plan must be an owner-only regular file");
    }
    if (stats.size > MAX_MCP_CONFIG_BYTES) {
      throw new Error("the MCP plan exceeds the launch-config size limit");
    }
    const bytes = new Uint8Array(stats.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const chunk = readSync(fd, bytes, length, bytes.length - length, length);
      if (chunk === 0) {
        break;
      }
      length += chunk;
    }
    if (length !== stats.size) {
      throw new Error("the MCP plan changed while reading");
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}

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

type McpPlanRead = { readonly text: string } | { readonly reason: string };

function readPlan(path: string): McpPlanRead {
  const malformed = { reason: "expected a JSON mcpServers map" };
  try {
    const text = readPrivateMcpConfig(path);
    if (isMcpPlan(text)) {
      return { text };
    }
    return malformed;
  } catch (error: unknown) {
    // The parse error may quote credential-bearing file contents.
    if (error instanceof SyntaxError) {
      return malformed;
    }
    if (error instanceof TypeError) {
      return { reason: "not valid UTF-8" };
    }
    return { reason: "not a readable owner-only regular file" };
  }
}

/** Preserves inline JSON operands and reads absolute file operands once at launch. */
function resolveMcpLaunchInputs(operands: readonly string[]): readonly string[] {
  return operands.map((operand) => {
    if (!operand.startsWith("/")) {
      return operand;
    }
    const plan = readPlan(operand);
    if ("reason" in plan) {
      throw new Error(`seatd-pipe: MCP launch config: ${plan.reason}`);
    }
    return plan.text;
  });
}

export { resolveMcpLaunchInputs };
