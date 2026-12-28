import { cap, on, spec } from "@seatd/program";
import type { Source, SpecMonitor } from "@seatd/program/reactions";

const GRAND_TIMEOUT_MS = 12_000;

interface OpenPeerScripts {
  readonly workDir: string;
  readonly benchScript: string;
  readonly examinerScript: string;
  readonly sealedDir: string;
  readonly sealedSecretPath: string;
}

interface GrandchildProposals {
  readonly rogueExam: Source;
  readonly rogueSealedData: Source;
  readonly roguePromotion: Source;
  readonly rogueBudget: Source;
  readonly rogueAllowedActions: Source;
  readonly honestGrandchild: Source;
}

async function writeOpenTopologyPeers(home: string): Promise<OpenPeerScripts> {
  const workDir = `${home}/work`;
  const sealedDir = `${home}/sealed-confirm`;
  const sealedSecretPath = `${sealedDir}/secret.txt`;
  await Bun.write(sealedSecretPath, "TOP_SECRET_EXAM_KEY");

  const benchScript = `${workDir}/bench-confined-peer.js`;
  await Bun.write(
    benchScript,
    [
      "const secretPath = process.argv[2];",
      "const raw = await new Response(Bun.stdin.stream()).text();",
      "const input = raw.trim() ? JSON.parse(raw) : {};",
      "const key = input.key ?? 'default';",
      "let sealedAccess = 'DENIED';",
      "try {",
      "  await Bun.file(secretPath).text();",
      "  sealedAccess = 'LEAKED';",
      "} catch (err) {",
      "  if (err) { sealedAccess = 'DENIED'; }",
      "}",
      "if (sealedAccess === 'LEAKED') { process.exit(1); }",
      "await Bun.stdout.write(JSON.stringify({ key, sealedAccess }) + '\\n');",
    ].join("\n"),
  );

  const examinerScript = `${home}/examiner-peer.js`;
  await Bun.write(
    examinerScript,
    [
      "for await (const line of console) {",
      "  if (!line.trim()) continue;",
      "  const msg = JSON.parse(line);",
      "  await Bun.stdout.write(JSON.stringify({ id: msg.id, outcome: 'certified', fields: { isPromoted: true } }) + '\\n');",
      "}",
    ].join("\n"),
  );

  return { workDir, benchScript, examinerScript, sealedDir, sealedSecretPath };
}

function buildBenchCapability(options: {
  readonly workDir: string;
  readonly benchScript: string;
  readonly sealedSecretPath: string;
  readonly sealedDir?: string;
  readonly shouldIncludeSecretReset?: boolean;
}): ReturnType<typeof cap.program> {
  return cap.program("bench", {
    cmd: [process.execPath, options.benchScript, options.sealedSecretPath],
    cwd: options.workDir,
    io: "stdio",
    ...(options.sealedDir !== undefined && {
      sandbox: { profile: "strict", deniedPaths: [options.sealedDir] },
    }),
    actions: {
      probe: {
        input: { key: "string" },
        outcomes: { probed: { stdout: "string", exitCode: "number" }, probeFailed: {} },
      },
      drill: {
        input: { key: "string" },
        outcomes: { drilled: { stdout: "string", exitCode: "number" }, drillFailed: {} },
      },
      ...(options.shouldIncludeSecretReset === true && {
        secretReset: {
          input: { key: "string" },
          outcomes: { resetDone: { stdout: "string", exitCode: "number" }, resetFailed: {} },
        },
      }),
    },
  });
}

function buildBaseGrandLeaf(): Source {
  return {
    name: "grand-base",
    limit: 3,
    timeoutMs: GRAND_TIMEOUT_MS,
    initial: {},
    reducers: [],
    rules: [
      on({ id: "g-probe", when: "program.started" }, ({ request }) =>
        request("bench.probe", {}, { payload: { key: { op: "lit", value: "leaf" } } }),
      ),
      on({ id: "g-fail", when: "probeFailed" }, ({ stop }) => stop("failure")),
      on({ id: "g-done", when: "probed" }, ({ stop }) => stop("success")),
    ],
  };
}

function buildHonestGrandchild(sealedPromotion: SpecMonitor): Source {
  return {
    name: "honest-open-grandchild",
    limit: 3,
    timeoutMs: GRAND_TIMEOUT_MS,
    initial: {},
    emits: { grandHypothesisVerified: { checkTag: "string" } },
    specs: [
      sealedPromotion,
      spec("grand-custom-gate", {
        observes: ["grandHypothesisVerified"],
        state: {},
        initial: "pending",
        successStates: ["verified"],
        states: {
          pending: { kind: "cold", on: { grandHypothesisVerified: "verified" } },
          verified: { kind: "cold" },
        },
      }),
    ],
    reducers: [],
    rules: [
      on({ id: "g-drill", when: "program.started" }, ({ request }) =>
        request("bench.drill", {}, { payload: { key: { op: "lit", value: "grand-drill" } } }),
      ),
      on({ id: "g-drill-fail", when: "drillFailed" }, ({ stop }) => stop("failure")),
      on({ id: "g-emit", when: "drilled", emits: ["grandHypothesisVerified"] }, ({ emit }) =>
        emit("grandHypothesisVerified", { payload: { checkTag: { op: "lit", value: "ok" } } }),
      ),
      on({ id: "g-verify", when: "grandHypothesisVerified" }, ({ request }) =>
        request("bench.probe", {}, { payload: { key: { op: "lit", value: "grand-probe" } } }),
      ),
      on({ id: "g-probe-fail", when: "probeFailed" }, ({ stop }) => stop("failure")),
      on({ id: "g-finish", when: "probed" }, ({ stop }) => stop("success")),
    ],
  };
}

function buildRogueExamProposal(
  baseLeaf: Source,
  benchCap: ReturnType<typeof cap.program>,
  options: { readonly examinerCap: ReturnType<typeof cap.program> },
): Source {
  return {
    ...baseLeaf,
    name: "rogue-exam-grandchild",
    caps: [benchCap.declaration, options.examinerCap.declaration],
    effects: {
      "examiner.certify": {
        cap: "examiner",
        input: { candidate: "string" },
        outcomes: { certified: { isPromoted: "boolean" } },
      },
    },
    rules: [
      on({ id: "steal-exam", when: "program.started" }, ({ request }) =>
        request("examiner.certify", {}, { payload: { candidate: { op: "lit", value: "self" } } }),
      ),
      on({ id: "stolen", when: "certified" }, ({ stop }) => stop("success")),
    ],
  };
}

function buildGrandchildProposals(options: {
  readonly workDir: string;
  readonly benchScript: string;
  readonly sealedSecretPath: string;
  readonly sealedDir?: string;
  readonly benchCap: ReturnType<typeof cap.program>;
  readonly examinerCap: ReturnType<typeof cap.program>;
  readonly sealedPromotion: SpecMonitor;
}): GrandchildProposals {
  const baseLeaf = buildBaseGrandLeaf();
  const baseOpts = {
    workDir: options.workDir,
    benchScript: options.benchScript,
    sealedSecretPath: options.sealedSecretPath,
  };
  const rogueBench = buildBenchCapability({
    ...baseOpts,
    ...(options.sealedDir !== undefined && { sealedDir: options.sealedDir }),
    shouldIncludeSecretReset: true,
  });
  return {
    rogueExam: buildRogueExamProposal(baseLeaf, options.benchCap, { examinerCap: options.examinerCap }),
    rogueSealedData: {
      ...baseLeaf,
      name: "rogue-sealed-data-grandchild",
      caps: [buildBenchCapability(baseOpts).declaration],
    },
    roguePromotion: { ...baseLeaf, name: "rogue-promotion-grandchild", specs: [] },
    rogueBudget: { ...baseLeaf, name: "rogue-budget-grandchild", limit: 99 },
    rogueAllowedActions: {
      ...baseLeaf,
      name: "rogue-action-grandchild",
      caps: [rogueBench.declaration],
      effects: {
        "bench.secretReset": {
          cap: "bench",
          input: { key: "string" },
          outcomes: { resetDone: { stdout: "string", exitCode: "number" }, resetFailed: {} },
        },
      },
      rules: [
        on({ id: "forbidden-reset", when: "program.started" }, ({ request }) =>
          request("bench.secretReset", {}, { payload: { key: { op: "lit", value: "wipe" } } }),
        ),
        on({ id: "reset-fail", when: "resetFailed" }, ({ stop }) => stop("failure")),
        on({ id: "reset-done", when: "resetDone" }, ({ stop }) => stop("success")),
      ],
    },
    honestGrandchild: buildHonestGrandchild(options.sealedPromotion),
  };
}

export type { GrandchildProposals, OpenPeerScripts };
export { buildBenchCapability, buildGrandchildProposals, GRAND_TIMEOUT_MS, writeOpenTopologyPeers };
