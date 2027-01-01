import { afterAll, expect, test } from "bun:test";
import reviewed from "./desktop-mapping.review.json" with { type: "json" };

const root = new URL("../", import.meta.url);
const trees = `/tmp/seatd-mapping-${crypto.randomUUID()}`;
const generator = "scripts/desktop-mapping.ts";
const catalog = "docs/desktop-agy-contract/operations.json";
const desktopRows = "desktop_rows";
const nativeRows = "native_rows";
const desktop = "apps/pipe/src/translators/desktop-vocabulary.policy.ts";
const native = "apps/pipe/src/drivers/agy/agy-picker-projection.policy.ts";

afterAll(async () => {
  await Bun.$`rm -rf ${trees}`;
});

interface FixtureRow {
  id: string;
  intent: string;
  operation: { type: string };
  source: { direction: string; name: string; fields: string[] };
  projection: {
    copy?: Record<string, unknown>;
    mode?: string;
    priorities?: Record<string, unknown>;
    states?: Record<string, unknown>;
    command?: string;
  };
}

interface Catalog {
  [desktopRows]: FixtureRow[];
  [nativeRows]: FixtureRow[];
}

async function fixture(): Promise<string> {
  const tree = `${trees}/${crypto.randomUUID()}`;
  const paths = [
    catalog,
    generator,
    "scripts/desktop-mapping-schema.ts",
    "scripts/desktop-mapping.review.json",
    desktop,
    native,
    ...Object.keys(reviewed.callers).map((path) => `apps/pipe/src/${path}`),
  ];
  await Promise.all(paths.map((path) => Bun.write(`${tree}/${path}`, Bun.file(new URL(path, root)))));
  return tree;
}

function invoke(tree: string, ...args: string[]): { exit: number; error: string } {
  const run = Bun.spawnSync(["bun", generator, ...args], { cwd: tree, stdout: "pipe", stderr: "pipe" });
  return { exit: run.exitCode, error: run.stderr.toString() };
}

async function altered(change: (catalogCopy: Catalog) => void): Promise<string> {
  const tree = await fixture();
  const path = `${tree}/${catalog}`;
  const copy: Catalog = await Bun.file(path).json();
  change(copy);
  await Bun.write(path, JSON.stringify(copy));
  const outcome = invoke(tree, "--check");
  if (outcome.exit === 0) {
    throw new Error("Accepted an invalid catalog");
  }
  return outcome.error;
}

function row(copy: Catalog, id: string): FixtureRow {
  const match = [...copy[desktopRows], ...copy[nativeRows]].find((entry) => entry.id === id);
  if (!match) {
    throw new Error(`Missing operation ${id}`);
  }
  return match;
}

test("the public emitter reproduces both reviewed modules and the build accepts them", async () => {
  const tree = await fixture();
  await Bun.write(`${tree}/${desktop}`, "");
  await Bun.write(`${tree}/${native}`, "");
  expect(invoke(tree)).toEqual({ exit: 0, error: "" });
  expect(invoke(tree, "--check")).toEqual({ exit: 0, error: "" });
});

for (const model of [
  "request_id",
  "model.trim()",
  "Date.now()",
  "await approval",
  "this.pending",
  "process.env",
  "queue.push(model)",
  "then",
  "constructor",
  "model; throw 1",
  { read: "model" },
  ["model"],
  null,
]) {
  test(`field copies reject ${JSON.stringify(model)}`, async () => {
    const failure = await altered((copy) => {
      row(copy, "desktop/controls/out/set_model").projection.copy = { model };
    });
    expect(failure).toContain("Invalid copy");
  });
}

for (const field of ["handler", "if", "timeout", "callback", "retry", "store", "write", "__proto__"]) {
  test(`mapping grammar excludes ${field}`, async () => {
    const failure = await altered((copy) => {
      const target = row(copy, "desktop/controls/out/set_model");
      target.projection = { ...target.projection, [field]: "model" };
    });
    expect(failure).toContain("Unexpected mapping fields");
  });
}

test("exchange two valid intents and operation types", async () => {
  const error = await altered((copy) => {
    const settings = row(copy, "desktop/controls/out/get_settings");
    const usage = row(copy, "desktop/controls/out/get_usage");
    [usage.intent, settings.intent] = [settings.intent, usage.intent];
    usage.operation.type = usage.intent;
    settings.operation.type = settings.intent;
  });
  expect(error).toContain("control bindings changed");
});

for (const field of ["response.request_id", "response.subtype", "response.response"]) {
  test(`the response source must declare ${field}`, async () => {
    const failure = await altered((copy) => {
      const { source } = row(copy, "desktop/frames/both/control_response");
      source.fields = source.fields.filter((key) => key !== field);
    });
    expect(failure).toContain("Missing control response address or payload");
  });
}

const mutations: [string, (copy: Catalog) => void, string][] = [
  [
    "priority operation",
    (copy: Catalog): void => {
      const { projection } = row(copy, "desktop/frames/out/user");
      projection.priorities = { ...projection.priorities, next: "approve" };
    },
    "Invalid input operation",
  ],
  [
    "lifecycle completion",
    (copy: Catalog): void => {
      const { projection } = row(copy, "desktop/frames/in/command_lifecycle");
      projection.states = { ...projection.states, pickup: "completed" };
    },
    "Invalid lifecycle state",
  ],
  [
    "target substitution",
    (copy: Catalog): void => {
      row(copy, "desktop/controls/out/update_queued_message").projection.copy = {
        target: "before_message_uuid",
      };
    },
    "Invalid copy",
  ],
  [
    "command replacement",
    (copy: Catalog): void => {
      row(copy, "desktop/controls/out/get_usage").projection.command = "close";
    },
    "Invalid or duplicate projected operation",
  ],
  [
    "duplicate",
    (copy: Catalog): void => {
      copy[desktopRows].push(row(copy, "desktop/controls/out/set_model"));
    },
    "duplicate row",
  ],
  [
    "callback direction",
    (copy: Catalog): void => {
      row(copy, "desktop/controls/in/mcp_message").source.direction = "Desktop → CLI";
    },
    "Invalid control identity",
  ],
  [
    "reply direction",
    (copy: Catalog): void => {
      row(copy, "desktop/frames/both/control_response").source.direction = "CLI → Desktop";
    },
    "Invalid reply envelope",
  ],
  [
    "reply name",
    (copy: Catalog): void => {
      row(copy, "desktop/frames/both/control_response").source.name = "control_request";
    },
    "Invalid reply envelope",
  ],
  [
    "native mode",
    (copy: Catalog): void => {
      row(copy, "agy/interactive/model_effort").projection.mode = "print";
    },
    "Expected the native terminal picker",
  ],
  [
    "forged picker",
    (copy: Catalog): void => {
      const { projection } = row(copy, "agy/interactive/model_effort");
      projection.copy = { ...projection.copy, source: "print" };
    },
    "Unexpected mapping fields",
  ],
  [
    "identity",
    (copy: Catalog): void => {
      const { projection } = row(copy, "desktop/controls/in/can_use_tool");
      projection.copy = { ...projection.copy, id: "call" };
    },
    "Unexpected mapping fields",
  ],
];

for (const [label, change, reason] of mutations) {
  test(`operation provenance rejects ${label}`, async () => {
    expect(await altered(change)).toContain(reason);
  });
}

for (const [path, original, bypass] of [
  ["translators/desktop-operations.policy.ts", "return projected;", 'return { kind: "close", id };'],
  ["translators/desktop-operations.service.ts", "desktop-vocabulary.policy.ts", "local-hook.ts"],
  ["drivers/agy/agy-interactive.adapter.ts", "address.id, target", '"other", target'],
  ["stream/direct-pipe.adapter.ts", "binding.read(line)", "send(line)"],
  ["stream/operation-binding.service.ts", "translator.read(line)", "fake(line)"],
  ["translators/desktop-wire.policy.ts", "Object.hasOwn(catalog, name)", "false"],
  ["translators/desktop-requests.policy.ts", "desktopKeys.setModel", "desktopKeys.getUsage"],
] as const) {
  test(`cannot bypass a mapping from ${path}`, async () => {
    const tree = await fixture();
    const caller = `${tree}/apps/pipe/src/${path}`;
    const source = await Bun.file(caller).text();
    expect(source).toContain(original);
    await Bun.write(caller, source.replace(original, bypass));
    expect(invoke(tree, "--check").error).toContain(`updating its digest: ${path}`);
  });
}

test("re-emission cannot bless a modified generator or forged picker result", async () => {
  const tree = await fixture();
  const path = `${tree}/${generator}`;
  const source = await Bun.file(path).text();
  await Bun.write(path, source.replace("native_picker", "print"));
  expect(invoke(tree).exit).toBe(0);
  expect(invoke(tree, "--check").error).toContain("Generated mapping behavior changed");
});

test("reject a hand-edited generated module", async () => {
  const tree = await fixture();
  await Bun.write(`${tree}/${desktop}`, "setTimeout(run, 1);");
  expect(invoke(tree, "--check").error).toContain("source differs from the catalog");
});
