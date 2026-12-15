// Executed as a control binary, not imported. State lives only in the fixture's dedicated XDG directory.
const DELAY_MS = 10_000;
const EXIT_CODE = 23;
const MARKER_DELAY_MS = 25;
const argv = process.argv.slice(2);
const dir: string = Bun.env.XDG_CONFIG_HOME ?? "";
if (!dir.startsWith("/tmp/seatd-plain-")) {
  throw new Error("test directory required");
}
const mode = (await Bun.file(`${dir}/mode`).text()).trim();
const object = Bun.file(`${dir}/object.json`);
function answer(value: unknown): never {
  process.stdout.write(JSON.stringify(value));
  process.exit(0);
}
function missing(): never {
  process.stderr.write(JSON.stringify({ code: "NOT_FOUND", message: "sandbox not found" }));
  process.exit(1);
}
function option(name: string): string {
  const index = argv.indexOf(name);
  if (index < 0) {
    throw new Error("missing option");
  }
  return argv[index + 1] ?? "";
}
if (argv.includes("status")) {
  if (mode === "slow") {
    await Bun.write(`${dir}/waiting`, "1");
    await Bun.sleep(DELAY_MS);
  }
  if (mode === "http") {
    answer({ status: "connected_http", authentication: { status: "authenticated" } });
  }
  if (mode === "unauthorized") {
    answer({ status: "connected", authentication: { status: "unverified" } });
  }
  if (mode === "offline") {
    answer({ status: "disconnected", authentication: { status: "authenticated" } });
  }
  answer({ status: "connected", authentication: { status: "authenticated" } });
}
if (argv.includes("info")) {
  if (mode === "degraded") {
    answer({ status: "degraded" });
  }
  answer({ status: "healthy" });
}
if (argv.includes("lint")) {
  if (mode === "lint") {
    process.exit(1);
  }
  process.exit(0);
}
async function inspect(): Promise<never> {
  if (mode === "malformed") {
    process.stderr.write("{not valid JSON}");
    process.exit(1);
  }
  if (mode === "collision") {
    answer({ name: "preexisting" });
  }
  if (mode === "denied" || (mode === "lost" && (await Bun.file(`${dir}/deleted`).exists()))) {
    process.stderr.write("permission denied: sandbox not found");
    process.exit(1);
  }
  if (!(await object.exists())) {
    missing();
  }
  const value: Record<string, unknown> = await object.json();
  if (await Bun.file(`${dir}/deleted`).exists()) {
    await observeDeletion(value);
  }
  if (mode === "wrongWorkspace") {
    value.workspace = "other";
  }
  if (mode === "unknown") {
    value.phase = "unexpected";
  }
  if (mode === "rejected") {
    Object.assign(value, Object.fromEntries([["configuration_admission", { state: "rejected" }]]));
  }
  if (mode === "changed") {
    value.id = "replacement";
  }
  if (mode === "foreign") {
    value.labels = {};
  }
  if (mode === "pending") {
    value.provisioning = Object.fromEntries([["driver_operation_pending", true]]);
  }
  if (mode === "error") {
    value.provisioning = Object.fromEntries([["cleanup_error", "not cleaned"]]);
  }
  answer(value);
}
async function observeDeletion(value: Record<string, unknown>): Promise<void> {
  if (mode !== "deleting" && mode !== "stalled") {
    return;
  }
  const marker = Bun.file(`${dir}/deleting`);
  if (await marker.exists()) {
    await Bun.write(`${dir}/polled`, "1");
    if (mode === "deleting") {
      await object.delete();
      missing();
    }
  }
  await Bun.write(marker, "1");
  value.phase = "Deleting";
  value.provisioning = Object.fromEntries([["driver_operation_pending", true]]);
}
async function waitForRelease(): Promise<void> {
  if (!(await Bun.file(`${dir}/release`).exists())) {
    await Bun.sleep(MARKER_DELAY_MS);
    await waitForRelease();
  }
}
async function create(): Promise<void> {
  const [, marker] = option("--label").split("=");
  const name = option("--name");
  const labels = { "seatd.resource-id": marker, "seatd.managed-by": "seatd" };
  await Bun.write(`${dir}/create.json`, JSON.stringify(argv));
  await Bun.write(
    object,
    JSON.stringify({
      name,
      id: "unique",
      workspace: option("--workspace"),
      phase: "Ready",
      ...Object.fromEntries([["configuration_admission", { state: "accepted" }]]),
      provisioning: Object.fromEntries([["driver_operation_pending", false]]),
      labels,
    }),
  );
  process.stdout.write("guest ready\n");
  for await (const chunk of Bun.stdin.stream()) {
    process.stdout.write(`guest received ${new TextDecoder().decode(chunk)}\n`);
    break;
  }
  process.exit(EXIT_CODE);
}
if (argv.includes("get")) {
  await inspect();
}
if (argv.includes("delete")) {
  if (mode === "failedDelete") {
    process.exit(1);
  }
  await Bun.write(`${dir}/deleted`, JSON.stringify(argv));
  if (mode === "pauseDelete") {
    await waitForRelease();
  }
  if (!["remains", "deleting", "stalled"].includes(mode)) {
    await object.delete();
  }
  process.exit(0);
}
if (argv.includes("create")) {
  await create();
}
throw new Error("unexpected control arguments");
