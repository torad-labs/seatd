import { cap, on, program, reduce, spec } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import {
  type CheckObjective,
  compileProgram,
  type ExtensionPort,
  type ProgramPlan,
} from "@seatd/program/reactions";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { snapshot } from "./_program-session.ts";

const CHILD_TIMEOUT_MS = 20_000;
const PARENT_MARGIN_MS = 20_000;
const RESERVE_MS = 500;
const POLL_MS = 25;
const WAIT_TIMEOUT_MS = 45_000;
const INITIAL_ANSWER = 0;

const WORK_EFFECT = {
  "tool.work": {
    cap: "tool",
    input: { tag: "string" },
    outcomes: { worked: { trail: "string", answer: "number" } },
  },
} as const;

interface LateCleanupFixtureOptions {
  readonly home: string;
  readonly cleanupMs: number;
  readonly sigtermHoldMs: number;
  readonly workHoldMs?: number;
  readonly childTimeoutMs?: number;
  readonly isJobOneExitGated?: boolean;
}

interface PeerEventRecord {
  readonly ev: string;
  readonly name: string;
  readonly pid: number;
  readonly at: number;
}

function buildPeerSignalLines(
  home: string,
  options: { readonly sigtermHoldMs: number; readonly workHoldMs: number; readonly isGated: boolean },
): string[] {
  return [
    `const home = ${JSON.stringify(home)};`,
    `const holdMs = ${options.sigtermHoldMs};`,
    `const workMs = ${options.workHoldMs};`,
    `const isGated = ${options.isGated};`,
    "const role = process.argv[2] ?? 'child-work';",
    "let activeJob = 'work';",
    "let isClosing = false;",
    "const append = async (ev, name) => {",
    "  const entry = JSON.stringify({ ev, name, pid: process.pid, at: Date.now() }) + '\\n';",
    "  const path = home + '/peer-ledger.jsonl';",
    "  const prev = (await Bun.file(path).exists()) ? await Bun.file(path).text() : '';",
    "  await Bun.write(path, prev + entry);",
    "};",
    "const nextJobName = async () => {",
    "  const seqPath = home + '/job-seq.txt';",
    "  const prev = (await Bun.file(seqPath).exists()) ? Number(await Bun.file(seqPath).text()) : 0;",
    "  const next = prev + 1;",
    "  await Bun.write(seqPath, String(next));",
    "  return 'job-' + String(next);",
    "};",
    "if (role === 'child-work' && (holdMs > 0 || isGated)) {",
    "  const onStop = async () => {",
    "    if (isClosing) return;",
    "    isClosing = true;",
    "    await append('sigterm', activeJob);",
    "    if (isGated && activeJob === 'job-1') {",
    "      while (!(await Bun.file(home + '/allow-exit-1').exists())) { await Bun.sleep(20); }",
    "    } else if (holdMs > 0) { await Bun.sleep(holdMs); }",
    "    await append('exited', activeJob);",
    "    process.exit(0);",
    "  };",
    "  process.on('SIGTERM', () => { void onStop(); });",
    "  process.on('SIGHUP', () => { void onStop(); });",
    "}",
  ];
}

function buildPeerScriptSource(
  home: string,
  options: { readonly sigtermHoldMs: number; readonly workHoldMs: number; readonly isGated: boolean },
): string {
  return [
    ...buildPeerSignalLines(home, options),
    "for await (const line of console) {",
    "  if (!line.trim()) continue;",
    "  const msg = JSON.parse(line);",
    "  const kind = msg.name ?? msg.kind ?? msg.action ?? 'work';",
    "  if (kind === 'work') {",
    "    activeJob = isGated ? await nextJobName() : 'work';",
    "    await append('start', activeJob);",
    "    if (workMs > 0) { await Bun.sleep(workMs); }",
    "    else if (!isGated) {",
    "      while (!(await Bun.file(home + '/release').exists())) { await Bun.sleep(20); }",
    "    }",
    "    await append('end', activeJob);",
    "    const out = { id: msg.id, outcome: 'worked', fields: { trail: 'child-ok', answer: 42 } };",
    "    await Bun.stdout.write(JSON.stringify(out) + '\\n');",
    "  } else {",
    "    await append('start', kind);",
    "    const proposal = await Bun.file(home + '/child-source.json').text();",
    "    await append('end', kind);",
    "    const out = { id: msg.id, outcome: 'authored', fields: { proposal } };",
    "    await Bun.stdout.write(JSON.stringify(out) + '\\n');",
    "  }",
    "}",
  ].join("\n");
}

function buildChildBundle(
  home: string,
  options: { readonly script: string; readonly cleanupMs: number; readonly timeoutMs: number },
): { readonly childObjective: CheckObjective; readonly childSourceJson: string } {
  const tool = cap.program("tool", {
    cmd: [process.execPath, options.script, "child-work"],
    cwd: home,
    io: "jsonl",
    cleanupMs: options.cleanupMs,
    actions: {
      work: { input: { tag: "string" }, outcomes: { worked: { trail: "string", answer: "number" } } },
    },
  });
  const childSource = program({
    name: "late-cleanup-child",
    caps: [tool],
    initial: { trail: "", answer: INITIAL_ANSWER },
    reducers: [reduce({ id: "save-work", when: "worked" }, { trail: "trail", answer: "answer" })],
    rules: [
      on({ id: "do-work", when: "program.started" }, ({ request }) =>
        request("tool.work", {}, { payload: { tag: expr.lit("leaf") } }),
      ),
      on({ id: "finish-work", when: "worked" }, ({ stop }) => stop("success")),
    ],
  });
  const childObjective: CheckObjective = {
    action: "tool.work",
    timeoutMs: options.timeoutMs,
    caps: [tool.declaration],
    contract: spec({ scope: "late-cleanup-child", limit: 2, proof: "worked", effects: WORK_EFFECT }),
  };
  return { childObjective, childSourceJson: JSON.stringify(childSource) };
}

function buildParentObjective(options: {
  readonly authorTool: ReturnType<typeof cap.program>;
  readonly growPort: ExtensionPort;
  readonly parentTimeoutMs: number;
}): CheckObjective {
  return {
    action: "authorTool.author",
    timeoutMs: options.parentTimeoutMs,
    caps: [options.authorTool.declaration],
    extension: { maxDepth: 1, maxChildren: 1, maxProposals: 1, maxActions: 2, ports: [options.growPort] },
    contract: spec({
      scope: "late-cleanup-parent",
      limit: 3,
      proof: "childReturned",
      effects: {
        "authorTool.author": {
          cap: "authorTool",
          input: {},
          outcomes: { authored: { proposal: "string" } },
        },
        grow: {
          input: { proposal: "string" },
          outcomes: {
            childReturned: { child: "string", trail: "string", answer: "number" },
            childFailed: { reason: "string" },
          },
        },
      },
    }),
  };
}

async function buildLateCleanupParentPlan(options: LateCleanupFixtureOptions): Promise<ProgramPlan> {
  const { cleanupMs, home, sigtermHoldMs } = options;
  const childTimeoutMs = options.childTimeoutMs ?? CHILD_TIMEOUT_MS;
  const script = `${home}/late-cleanup-peer.js`;
  await Bun.write(
    script,
    buildPeerScriptSource(home, {
      sigtermHoldMs,
      workHoldMs: options.workHoldMs ?? 0,
      isGated: options.isJobOneExitGated === true,
    }),
  );
  const { childObjective, childSourceJson } = buildChildBundle(home, {
    script,
    cleanupMs,
    timeoutMs: childTimeoutMs,
  });
  await Bun.write(`${home}/child-source.json`, childSourceJson);
  const authorTool = cap.program("authorTool", {
    cmd: [process.execPath, script, "author"],
    cwd: home,
    io: "jsonl",
    cleanupMs,
    actions: { author: { input: {}, outcomes: { authored: { proposal: "string" } } } },
  });
  const growPort: ExtensionPort = {
    id: "grow",
    actions: ["tool.work"],
    reserveMs: RESERVE_MS,
    child: childObjective,
  };
  const parentTimeoutMs = childTimeoutMs + cleanupMs + RESERVE_MS + PARENT_MARGIN_MS;
  return compileProgram(
    program({
      name: "late-cleanup-parent",
      caps: [authorTool],
      initial: { proposal: "", childTrail: "", childAnswer: INITIAL_ANSWER, failReason: "" },
      reducers: [
        reduce({ id: "save-proposal", when: "authored" }, { proposal: "proposal" }),
        reduce(
          { id: "save-returned", when: "childReturned" },
          { childTrail: "trail", childAnswer: "answer" },
        ),
        reduce({ id: "save-refused", when: "childFailed" }, { failReason: "reason" }),
      ],
      rules: [
        on({ id: "author-child", when: "program.started" }, ({ request }) =>
          request("authorTool.author", {}),
        ),
        on({ id: "attach-child", when: "authored", reads: ["proposal"], attaches: ["grow"] }, ({ attach }) =>
          attach("grow", { proposal: "proposal" }),
        ),
        on({ id: "on-child-ok", when: "childReturned" }, ({ stop }) => stop("success")),
        on({ id: "on-child-fail", when: "childFailed" }, ({ stop }) => stop("failure")),
      ],
    }),
    buildParentObjective({ authorTool, growPort, parentTimeoutMs }),
  );
}

async function readPeerEvents(home: string): Promise<readonly PeerEventRecord[]> {
  const file = Bun.file(`${home}/peer-ledger.jsonl`);
  if (!(await file.exists())) {
    return [];
  }
  const text = (await file.text()).trim();
  if (text.length === 0) {
    return [];
  }
  return text.split("\n").map((line): PeerEventRecord => JSON.parse(line));
}

async function waitForPeerEvent(home: string, ev: string, options: { readonly name: string }): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  async function poll(): Promise<void> {
    const events = await readPeerEvents(home);
    if (events.some((entry) => entry.ev === ev && entry.name === options.name)) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for peer event ${ev}:${options.name}`);
    }
    await Bun.sleep(POLL_MS);
    return await poll();
  }
  await poll();
}

async function waitForSettledRun(
  daemon: PlainDaemon,
  id: string,
): Promise<Awaited<ReturnType<typeof snapshot>>> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  async function poll(): Promise<Awaited<ReturnType<typeof snapshot>>> {
    const snap = await snapshot(daemon, id);
    if (snap.endpoint.settled === true && snap.endpoint.isRetiring !== true) {
      return snap;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${id} to settle`);
    }
    await Bun.sleep(POLL_MS);
    return await poll();
  }
  return await poll();
}

export type { PeerEventRecord };
export { buildLateCleanupParentPlan, readPeerEvents, waitForPeerEvent, waitForSettledRun };
