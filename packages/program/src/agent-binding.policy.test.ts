import { expect, test } from "bun:test";
import { CompilerError, compile } from "./_compiler.ts";
import {
  effectiveSandboxNetwork,
  isDirectIsolateEndpoint,
  isPipeSandboxedEndpoint,
} from "./capabilities.types.ts";
import { type AgentOperations, cap, on, program } from "./program.types.ts";
import type { CheckObjective, Endpoint } from "./program-data.types.ts";

const TIMEOUT_MS = 30_000;

const BUILTIN_DRIVERS = [
  ["acp", "pipe-agent:acp", "agent-turn:acp", "agent-turn:codex"],
  ["claude", "pipe-agent:claude-stream", "agent-turn:claude-stream", "agent-turn:acp"],
  ["codex", "pipe-agent:codex", "agent-turn:codex", "agent-turn:acp"],
  ["agy", "pipe-agent:agy", "agent-turn:agy", "agent-turn:acp"],
] as const;

function mismatchedEndpoints(
  endpoint: Endpoint,
  pipeAdapter: string,
  otherTurnCatalog: string,
): readonly Endpoint[] {
  return [
    { ...endpoint, catalog: { adapter: pipeAdapter, revision: "1" } },
    { ...endpoint, catalog: { adapter: endpoint.catalog.adapter, revision: "1" } },
    { ...endpoint, catalog: { adapter: otherTurnCatalog, revision: "3" } },
    { ...endpoint, template: { ...endpoint.template, io: "stdio" } },
  ];
}

test("checkCatalog and defaultCatalogFor validate all four built-in agent drivers and reject mismatches", () => {
  for (const [, pipeAdapter, turnCatalog, otherTurnCatalog] of BUILTIN_DRIVERS) {
    const declaration = compile("binding", "assistant", {
      cmd: ["runner"],
      cwd: "/work",
      io: "agent",
      adapter: pipeAdapter,
      actions: {
        prompt: {
          input: { brief: "string" },
          outcomes: { answered: { turnId: "string" }, failed: {} },
        },
      },
    });
    expect(declaration.kind).toBe("pipe-agent");
    if (declaration.kind !== "pipe-agent") {
      throw new Error("Expected pipe-agent capability");
    }
    expect(declaration.endpoint.template).toMatchObject({ io: "agent", adapter: pipeAdapter });
    expect(declaration.endpoint.catalog).toEqual({ adapter: turnCatalog, revision: "3" });
    expect(compile("pin", declaration.endpoint, TIMEOUT_MS).catalog).toEqual({
      adapter: turnCatalog,
      revision: "3",
    });
    for (const invalid of mismatchedEndpoints(declaration.endpoint, pipeAdapter, otherTurnCatalog)) {
      expect(() => compile("pin", invalid, TIMEOUT_MS)).toThrow(CompilerError);
    }
  }
});

const SANDBOX_CONFIG = {
  deniedPaths: ["/work/project/confirm", "/work/project/secrets", "/work/project/confirm"],
  readOnlyRoots: ["/work/project", "/opt/tools"],
  readOnlyPaths: ["/opt/tools", "/usr/share/data"],
} as const;

test("cap.agent configures providers, isolate sandbox roots and deniedPaths, and rejects invalid configs", () => {
  for (const [provider, pipeAdapter, turnCatalog] of BUILTIN_DRIVERS) {
    const declaration = compile("agent", `agent-${provider}`, {
      provider,
      cwd: "/work/project",
      args: ["--flag"],
      sandbox: SANDBOX_CONFIG,
      actions: {
        audit: {
          prompt: "Audit the repository",
          input: { target: "string" },
          outcomes: { audited: { verdict: "string", score: "number" }, auditFailed: {} },
        },
      },
    });
    expect(declaration.kind).toBe("pipe-agent");
    if (declaration.kind !== "pipe-agent") {
      throw new Error("Expected pipe-agent capability");
    }
    expect(declaration.endpoint.template.adapter).toBe(pipeAdapter);
    expect(declaration.endpoint.template.io).toBe("agent");
    expect(declaration.endpoint.template.argv.at(-1)).toBe("--flag");
    expect(declaration.endpoint.catalog).toEqual({ adapter: turnCatalog, revision: "3" });
    expect(declaration.endpoint.confinement).toEqual({
      provider: "isolate",
      profile: "agent-sandbox",
      deniedPaths: ["/work/project/confirm", "/work/project/secrets"],
      readOnlyPaths: ["/opt/tools", "/usr/share/data", "/work/project"],
      network: "inherit",
    });
    expect(effectiveSandboxNetwork(declaration.endpoint)).toBe("inherit");
    expect(isPipeSandboxedEndpoint(declaration.endpoint)).toBe(true);
    expect(isDirectIsolateEndpoint(declaration.endpoint)).toBe(false);
  }
  expect(() =>
    compile("agent", "bad-sandbox", {
      provider: "claude",
      cwd: "/work",
      sandbox: { readOnlyRoots: ["relative/path"] },
      actions: { audit: { prompt: "Inspect", input: {}, outcomes: { ok: {}, failed: {} } } },
    }),
  ).toThrow("readOnlyPaths");
  expect(() =>
    compile("agent", "bad-denied", {
      provider: "codex",
      cwd: "/work",
      sandbox: { deniedPaths: ["relative/denied"] },
      actions: { audit: { prompt: "Inspect", input: {}, outcomes: { ok: {}, failed: {} } } },
    }),
  ).toThrow("deniedPaths");
});

const REVIEWER_ACTIONS: AgentOperations = {
  reviewPatch: {
    prompt: "Review the diff and emit structured findings.",
    input: { diff: "string", branch: "string" },
    outcomes: {
      patchReviewed: {
        verdict: {
          kind: "union",
          variants: [
            { kind: "literal", value: "approve" },
            { kind: "literal", value: "revise" },
          ],
        },
        score: "number",
        note: { kind: "nullable", of: "string" },
        findings: { kind: "array", element: { kind: "ref", name: "finding" }, maxLength: 8 },
        turnId: "string",
      },
      reviewFailed: { reason: "string" },
    },
  },
  ping: {
    input: { brief: "string" },
    outcomes: { pong: { turnId: "string", summary: "string" }, pingFailed: {} },
  },
  steer: {
    input: { turnActionId: "string", guidance: "string" },
    outcomes: { steered: {}, steerFailed: {} },
  },
};

function buildComplexAgentSource(): ReturnType<typeof program> {
  const reviewer = cap.agent("reviewer", {
    provider: "claude",
    cwd: "/work/repo",
    schemas: { finding: { kind: "object", properties: { file: "string", line: "number" } } },
    actions: REVIEWER_ACTIONS,
  });
  return program({
    name: "review-flow",
    caps: [reviewer],
    initial: { diff: "head.patch", branch: "main", followUp: "ping", turnId: "act-1" },
    limit: 4,
    timeoutMs: TIMEOUT_MS,
    rules: [
      on({ id: "start", when: "program.started", reads: ["diff", "branch"] }, ({ request }) =>
        request("reviewer.reviewPatch", { diff: "diff", branch: "branch" }),
      ),
      on({ id: "after-review", when: "patchReviewed", reads: ["followUp"] }, ({ request }) =>
        request("reviewer.ping", { brief: "followUp" }),
      ),
      on({ id: "after-ping", when: "pong", reads: ["turnId", "followUp"] }, ({ request }) =>
        request("reviewer.steer", { turnActionId: "turnId", guidance: "followUp" }),
      ),
      on({ id: "done", when: "steered" }, ({ stop: finish }) => finish("success")),
      on({ id: "fail-review", when: "reviewFailed" }, ({ stop: finish }) => finish("failure")),
      on({ id: "fail-ping", when: "pingFailed" }, ({ stop: finish }) => finish("failure")),
      on({ id: "fail-steer", when: "steerFailed" }, ({ stop: finish }) => finish("failure")),
    ],
  });
}

const EXPECTED_REVIEW_PATCH_PROMPT = {
  brief: "Review the diff and emit structured findings.",
  expectedSchema: {
    $defs: {
      finding: {
        additionalProperties: false,
        properties: { file: { type: "string" }, line: { type: "number" } },
        required: ["file", "line"],
        type: "object",
      },
    },
    additionalProperties: false,
    properties: {
      findings: { items: { $ref: "#/$defs/finding" }, maxItems: 8, type: "array" },
      note: { anyOf: [{ type: "string" }, { type: "null" }] },
      score: { type: "number" },
      verdict: {
        anyOf: [
          { const: "approve", type: "string" },
          { const: "revise", type: "string" },
        ],
      },
    },
    required: ["findings", "score", "verdict"],
    type: "object",
  },
} as const;

function forgedControlObjective(baseEndpoint: Endpoint, forbidden: string): CheckObjective {
  const forgedEndpoint: Endpoint = {
    ...baseEndpoint,
    actions: [forbidden],
    outcomes: { [forbidden]: { success: "done", failure: "failed" } },
    prompts: { [forbidden]: { brief: "forged" } },
  };
  return {
    action: `reviewer.${forbidden}`,
    timeoutMs: TIMEOUT_MS,
    caps: [{ id: "reviewer", kind: "pipe-agent", mode: "exclusive", endpoint: forgedEndpoint }],
  };
}

test("cap.agent lowers custom domain actions to prompts with derived expectedSchema and rejects raw controls", () => {
  const source = buildComplexAgentSource();
  const plan = compile("program", source);
  const capEntry = plan.caps?.find((entry) => entry.id === "reviewer");
  if (capEntry?.kind !== "pipe-agent") {
    throw new Error("Expected reviewer pipe-agent capability");
  }
  expect(capEntry.endpoint.prompts?.reviewPatch).toEqual(EXPECTED_REVIEW_PATCH_PROMPT);
  expect(capEntry.endpoint.prompts?.ping).toEqual({ briefField: "brief" });
  expect(capEntry.endpoint.prompts?.steer).toBeUndefined();
  for (const forbidden of ["interrupt", "input", "set_model", "switchModel", "reply_mcp"]) {
    expect(() =>
      compile("agent", "hijack", {
        provider: "claude",
        cwd: "/work",
        actions: { [forbidden]: { input: {}, outcomes: { done: {}, failed: {} } } },
      }),
    ).toThrow(CompilerError);
    expect(() =>
      compile("caps", forgedControlObjective(capEntry.endpoint, forbidden), [`reviewer.${forbidden}`]),
    ).toThrow(CompilerError);
  }
});

test("offline agents keep their translator and only networked tools bypass the offline broker", () => {
  const offlineAgent = compile("agent", "offline-agent", {
    provider: "claude",
    cwd: "/work/project",
    sandbox: { deniedPaths: ["/work/project/confirm"], network: "none" },
    actions: { audit: { prompt: "Inspect", input: {}, outcomes: { ok: {}, failed: {} } } },
  });
  expect(offlineAgent.kind === "pipe-agent" && offlineAgent.endpoint.confinement).toEqual({
    provider: "isolate",
    profile: "agent-sandbox",
    deniedPaths: ["/work/project/confirm"],
    network: "none",
  });
  if (offlineAgent.kind !== "pipe-agent") {
    throw new Error("Missing pipe endpoint");
  }
  expect(effectiveSandboxNetwork(offlineAgent.endpoint)).toBe("none");
  expect(isPipeSandboxedEndpoint(offlineAgent.endpoint)).toBe(true);
  const isolatedTool = compile("binding", "strict-tool", {
    cmd: ["/bin/tool"],
    cwd: "/work/project",
    io: "jsonl",
    sandbox: { profile: "k3-strict", deniedPaths: ["/work/project/confirm"] },
    actions: { check: { input: {}, outcomes: { ok: {}, failed: {} } } },
  });
  const networkedTool = compile("binding", "http-tool", {
    cmd: ["/bin/tool"],
    cwd: "/work/project",
    io: "jsonl",
    sandbox: { deniedPaths: ["/work/project/confirm"], network: "inherit" },
    actions: { check: { input: {}, outcomes: { ok: {}, failed: {} } } },
  });
  if (isolatedTool.kind !== "pipe-tool" || networkedTool.kind !== "pipe-tool") {
    throw new Error("Missing pipe endpoint");
  }
  expect(effectiveSandboxNetwork(isolatedTool.endpoint)).toBe("none");
  expect(isDirectIsolateEndpoint(isolatedTool.endpoint)).toBe(true);
  expect(isPipeSandboxedEndpoint(isolatedTool.endpoint)).toBe(false);
  expect(effectiveSandboxNetwork(networkedTool.endpoint)).toBe("inherit");
  expect(isPipeSandboxedEndpoint(networkedTool.endpoint)).toBe(true);
  expect(isDirectIsolateEndpoint(networkedTool.endpoint)).toBe(false);
});
