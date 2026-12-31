import { type Binding, cap, on, program, reduce } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { probeSnippet, type SealedSandboxWorld, TIMEOUT_MS } from "./_sandbox-world.ts";

async function buildSandboxedAgentAndToolPlan(
  world: SealedSandboxWorld,
  rootTokenPath: string,
): Promise<ProgramPlan> {
  const snippet = probeSnippet(world, rootTokenPath);
  const agentPeerPath = `${world.workDir}/claude-stream-peer.mjs`;
  const toolPeerPath = `${world.workDir}/http-tool-peer.mjs`;
  await Promise.all([
    Bun.write(
      agentPeerPath,
      [
        snippet,
        "process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-p2' }) + '\\n');",
        "for await (const line of console) {",
        "  if (!line.trim()) continue;",
        "  const frame = JSON.parse(line);",
        "  if (frame.type === 'control_request') {",
        "    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } }) + '\\n');",
        "    continue;",
        "  }",
        "  if (frame.type === 'user') {",
        "    process.stdout.write(JSON.stringify({ type: 'user', uuid: frame.uuid, isReplay: true }) + '\\n');",
        "    const probed = await probeBoundaries();",
        "    const answer = JSON.stringify(probed);",
        "    process.stdout.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } }) + '\\n');",
        "    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', uuid: crypto.randomUUID(), is_error: false, session_id: 'sess-p2', result: answer }) + '\\n');",
        "  }",
        "}",
      ].join("\n"),
    ),
    Bun.write(
      toolPeerPath,
      [
        snippet,
        "for await (const line of console) {",
        "  if (!line.trim()) continue;",
        "  const msg = JSON.parse(line);",
        "  const probed = await probeBoundaries();",
        "  process.stdout.write(JSON.stringify({ id: msg.id, outcome: 'toolChecked', fields: probed }) + '\\n');",
        "}",
      ].join("\n"),
    ),
  ]);

  return agentPlan(agentBindings(world, { agentPeerPath, toolPeerPath }));
}
function agentBindings(
  world: SealedSandboxWorld,
  paths: { agentPeerPath: string; toolPeerPath: string },
): { coder: Binding; httpTool: ReturnType<typeof cap.program> } {
  const { agentPeerPath, toolPeerPath } = paths;
  const deniedPaths = [world.sealedDir, world.sealedFilePath, world.inWorkSealedDir];
  const coder = cap.agent("coder", {
    provider: "claude",
    cmd: [process.execPath, agentPeerPath],
    cwd: world.workDir,
    sandbox: { deniedPaths },
    actions: {
      investigate: {
        prompt: "Check network and filesystem boundaries.",
        input: { target: "string" },
        outcomes: {
          investigated: {
            networkHint: "string",
            isCwdWritable: "boolean",
            isSealedBlocked: "boolean",
          },
          investigateFailed: { reason: "string" },
        },
      },
    },
  });
  const httpTool = cap.program("httpTool", {
    cmd: [process.execPath, toolPeerPath],
    cwd: world.workDir,
    io: "jsonl",
    sandbox: { deniedPaths, network: "inherit" },
    actions: {
      verify: {
        input: { target: "string" },
        outcomes: {
          toolChecked: {
            networkHint: "string",
            isCwdWritable: "boolean",
            isSealedBlocked: "boolean",
          },
          toolFailed: {},
        },
      },
    },
  });

  return { coder, httpTool };
}
function agentPlan({ coder, httpTool }: ReturnType<typeof agentBindings>): ProgramPlan {
  return compileProgram(
    program({
      name: "agent-and-http-tool-sandbox",
      caps: [coder, httpTool],
      timeoutMs: TIMEOUT_MS,
      limit: 4,
      initial: {
        agentHint: "",
        isAgentWritable: false,
        isAgentSealed: false,
        toolHint: "",
        isToolWritable: false,
        isToolSealed: false,
      },
      reducers: [
        reduce(
          { id: "rec-agent", when: "investigated" },
          {
            agentHint: "networkHint",
            isAgentWritable: "isCwdWritable",
            isAgentSealed: "isSealedBlocked",
          },
        ),
        reduce(
          { id: "rec-tool", when: "toolChecked" },
          {
            toolHint: "networkHint",
            isToolWritable: "isCwdWritable",
            isToolSealed: "isSealedBlocked",
          },
        ),
      ],
      rules: [
        on({ id: "step-1", when: "program.started" }, ({ request }) =>
          request("coder.investigate", {}, { payload: { target: expr.lit("repo") } }),
        ),
        on({ id: "step-2", when: "investigated" }, ({ request }) =>
          request("httpTool.verify", {}, { payload: { target: expr.lit("repo") } }),
        ),
        on({ id: "done", when: "toolChecked" }, ({ stop }) => stop("success")),
        on({ id: "fail-agent", when: "investigateFailed" }, ({ stop }) => stop("failure")),
        on({ id: "fail-tool", when: "toolFailed" }, ({ stop }) => stop("failure")),
      ],
    }),
  );
}

export { buildSandboxedAgentAndToolPlan };
