import { replayDirectory } from "../apps/programs/src/adapters/host-files/program-files.adapter.ts";
import { initializeJournal } from "../apps/programs/src/adapters/sqlite/schema.sqlite.ts";
import { WorkflowStore } from "../apps/programs/src/adapters/sqlite/workflows.sqlite.ts";
import { HOST_TOKEN, standIn } from "../apps/programs/src/run/_daemon-stand-in.ts";
import { isJsonObjectValue } from "../packages/protocol/src/field-readers.ts";
import type { JsonObject, JsonValue } from "../packages/protocol/src/json-value.types.ts";
import { MANAGED_CAPABILITY } from "../packages/protocol/src/managed-pipes.ts";
import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";

const ROLE_TOKEN = "b".repeat(HOST_TOKEN.length);
const UNAUTHORIZED = 401;
const scripts = [
  "console.js",
  "console-view.js",
  "console-inspector.js",
  "console-roster.js",
  "console-graph.js",
  "console-layout.js",
  "console-map.js",
  "console-actions.js",
  "console-history.js",
];

function answer(request: JsonValue): Promise<JsonObject> {
  if (isJsonObjectValue(request)) {
    if (request.action === "inventory" && request.token === HOST_TOKEN) {
      return Promise.resolve({});
    }
    if (request.action === "menu" && request.role === "editor" && request.token === ROLE_TOKEN) {
      return Promise.resolve({ options: ["publish"] });
    }
  }
  throw new Error("Unexpected program request");
}

interface ConsoleResult {
  readonly exit: number | null;
  readonly stderr: string;
  readonly menu: unknown;
}

async function asset(url: URL, name: string): Promise<void> {
  const response = await fetch(new URL(name, url));
  let type = "text/javascript";
  if (name.endsWith(".html")) {
    type = "text/html";
  } else if (name.endsWith(".css")) {
    type = "text/css";
  }
  const { headers } = response;
  if (!(response.ok && headers.get("content-type")?.includes(type))) {
    throw new Error(`Expected ${type} for ${name}, got ${response.status} ${headers.get("content-type")}`);
  }
  if (
    headers.get("cache-control") !== "no-store" ||
    headers.get("referrer-policy") !== "no-referrer" ||
    !headers.get("content-security-policy")?.includes("script-src 'self'")
  ) {
    throw new Error(`Missing console privacy headers for ${name}`);
  }
  const source = Bun.file(`${import.meta.dir}/../apps/programs/src/${name}`);
  if ((await response.text()) !== (await source.text())) {
    throw new Error(`Console asset differs from source: ${name}`);
  }
}

async function page(url: URL): Promise<void> {
  if (url.hostname !== "127.0.0.1" || url.hash.length <= 1) {
    throw new Error("Expected a loopback URL with an access fragment");
  }
  for (const name of [...scripts, "console.css", "console-graph.css", "console-roster.css", "console.html"]) {
    await asset(url, name);
  }
  for (const name of ["console.ts", "/api"]) {
    if ((await fetch(new URL(name, url))).status !== UNAUTHORIZED) {
      throw new Error(`Expected authentication for ${name}`);
    }
  }
  const authorization = `Bearer ${url.hash.slice(1)}`;
  for (const visit of ["open", "reload"]) {
    const html = await fetch(url);
    const api = await fetch(new URL("/api", url), { headers: { authorization } });
    if (!(html.ok && api.ok)) {
      throw new Error(`Console ${visit} failed: page ${html.status}, API ${api.status}`);
    }
  }
}

async function roleMenu(url: URL): Promise<unknown> {
  const authorization = `Bearer ${url.hash.slice(1)}`;
  const result = await fetch(new URL("/action", url), {
    method: "POST",
    headers: { authorization, origin: url.origin, "content-type": "application/json" },
    body: JSON.stringify({ action: "menu", id: "sample" }),
  });
  return await result.json();
}

/** Exercise the real process outside the checkout. Only its daemon socket is a stand-in. */
export async function consoleSession(
  command: readonly string[],
  mode: "default" | "explicit",
): Promise<ConsoleResult> {
  using dir = replayDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  initializeJournal(store.db);
  using _socket = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority, "whoami-kind"], {
    undefined: () => ({ ok: true, result: { seat: "host", kind: "host" } }),
    program: answer,
  });
  const env = { [SEATD_VARIABLE.root.current]: dir.path };
  const args = [...command, "console"];
  if (mode === "explicit") {
    await Bun.write(`${dir.path}/editor.token`, ROLE_TOKEN);
    env[SEATD_VARIABLE.root.current] = `${dir.path}/other`;
    args.push("--role", "editor", "--root", dir.path);
  }
  const child = Bun.spawn(args, { cwd: dir.path, env, stdout: "pipe", stderr: "pipe" });
  const errors = new Response(child.stderr).text();
  let menu: unknown = null;
  try {
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let line = "";
    while (!line.includes("\n")) {
      const part = await reader.read();
      if (part.done) {
        throw new Error(`Console exited before startup: ${await errors}`);
      }
      line += decoder.decode(part.value, { stream: true });
    }
    const url = new URL(line.trim());
    await page(url);
    if (mode === "explicit") {
      menu = await roleMenu(url);
    }
  } finally {
    child.kill("SIGTERM");
    await child.exited;
  }
  return { exit: child.exitCode, stderr: await errors, menu };
}
