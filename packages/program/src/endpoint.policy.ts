import { checkProgramEnv } from "@seatd/protocol/program-stdio";
import {
  BUILTIN_PIPE_AGENT_CATALOGS,
  checkPrompts,
  normalizeAbsoluteList,
  pinPrompts,
  validateSandboxNetwork,
} from "./agent-prompts.policy.ts";
import { pinEndpointTimeouts, validateEndpointOutcomes } from "./native-outcomes.policy.ts";
import type { CheckObjective, ConfinementSpec, Endpoint, EndpointTemplate } from "./program.types.ts";
import { named, reservedAction } from "./requirements.policy.ts";
import { isRecord, text } from "./schema.policy.ts";
import { bindingRules, checkObservations } from "./signal-profile.policy.ts";
import { checkStdio, pinStdio } from "./stdio.policy.ts";

const confined = "seatd:confined";
const moduleHex = /^(?:[0-9a-f]{2})+$/u;
const moduleLimit = 32_768;

interface ConfinedInput {
  readonly id: string;
  readonly bytes: Uint8Array;
  readonly cleanupMs: number;
}

/** Pin bytes as inert data. Only the managed receiver can admit a module against the ABI. */
function pinConfined({ id, bytes, cleanupMs }: ConfinedInput): Endpoint {
  if (!(named(id) && Number.isSafeInteger(cleanupMs) && cleanupMs > 0)) {
    throw new Error("Expected a named confined endpoint and bounded cleanup");
  }
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > moduleLimit) {
    throw new Error("Expected 1 to 32768 module bytes");
  }
  const snapshot = new Uint8Array(bytes);
  return {
    template: { id, cwd: "/", workspace: "isolated", argv: [confined], adapter: confined },
    catalog: { adapter: confined, revision: "1" },
    actions: ["transform"],
    cleanupMs,
    confinement: {
      provider: "wasm-v1",
      hex: snapshot.toHex(),
      digest: Bun.CryptoHasher.hash("sha256", snapshot, "hex"),
    },
  };
}

function fields(value: unknown, keys: readonly string[]): void {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(value, k))
  ) {
    throw new Error(`Expected endpoint fields: ${keys.join(", ")}`);
  }
}

function launch(template: EndpointTemplate): EndpointTemplate {
  const { io, realmPolicy } = template;
  if (io !== undefined && !["stdio", "jsonl", "pty", "agent"].includes(io)) {
    throw new Error("Invalid endpoint io");
  }
  const keys = ["id", "cwd", "workspace", "argv", "adapter"];
  if (io) {
    keys.push("io");
  }
  if (realmPolicy) {
    keys.push("realmPolicy");
  }
  fields(template, keys);
  const { id, cwd, workspace, argv, adapter } = template;
  if (
    !(
      named(id) &&
      text(cwd) &&
      cwd.startsWith("/") &&
      text(adapter) &&
      (workspace === "shared" || workspace === "isolated")
    )
  ) {
    throw new Error("Invalid endpoint template");
  }
  if (
    !(
      Array.isArray(argv) &&
      text(argv[0]) &&
      [...argv].every((arg) => typeof arg === "string" && !arg.includes("\0"))
    )
  ) {
    throw new Error(`${id}: expected endpoint argv`);
  }
  return {
    id,
    cwd,
    workspace,
    argv: [...argv],
    adapter,
    ...(io && { io }),
    ...(realmPolicy && { realmPolicy }),
  };
}

function pinConfinement(base: Endpoint, confinement: ConfinementSpec): Endpoint {
  if (confinement.provider === "isolate") {
    if (!text(confinement.profile)) {
      throw new Error("Expected a named isolate confinement profile");
    }
    const network = validateSandboxNetwork(confinement.network);
    const deniedPaths = normalizeAbsoluteList("deniedPaths", confinement.deniedPaths);
    const readOnlyPaths = normalizeAbsoluteList("readOnlyPaths", confinement.readOnlyPaths);
    return {
      ...base,
      confinement: {
        provider: "isolate",
        profile: confinement.profile,
        ...(confinement.hasBrokerFd !== undefined && { hasBrokerFd: confinement.hasBrokerFd }),
        ...(deniedPaths !== undefined && { deniedPaths }),
        ...(readOnlyPaths !== undefined && { readOnlyPaths }),
        ...(network !== undefined && { network }),
      },
    };
  }
  fields(confinement, ["provider", "hex", "digest"]);
  const { provider, hex, digest } = confinement;
  if (
    provider !== "wasm-v1" ||
    typeof digest !== "string" ||
    typeof hex !== "string" ||
    hex.length > moduleLimit * 2 ||
    !moduleHex.test(hex)
  ) {
    throw new Error("Expected a bounded lowercase wasm-v1 module");
  }
  const { template, cleanupMs } = base;
  const pinned = pinConfined({ id: template.id, bytes: Uint8Array.fromHex(hex), cleanupMs });
  if (JSON.stringify(pinned) !== JSON.stringify({ ...base, confinement: { provider, hex, digest } })) {
    throw new Error("Confined launch or module digest changed");
  }
  return pinned;
}

function checkCatalog(template: EndpointTemplate, catalog: Endpoint["catalog"]): void {
  fields(catalog, ["adapter", "revision"]);
  const { adapter, revision } = catalog;
  if (!(text(adapter) && text(revision))) {
    throw new Error(`${template.id}: expected matching endpoint catalog and revision`);
  }
  const builtInAgent = BUILTIN_PIPE_AGENT_CATALOGS[template.adapter];
  if (builtInAgent !== undefined) {
    const isValidAgentIo = template.io === "agent" || template.io === undefined;
    if (!(isValidAgentIo && adapter === builtInAgent.adapter && revision === builtInAgent.revision)) {
      throw new Error(`${template.id}: expected matching endpoint catalog and revision`);
    }
    return;
  }
  const isMatching =
    adapter === template.adapter ||
    (template.io !== undefined && adapter === `seatd:${template.io}` && template.adapter === template.io) ||
    template.adapter.startsWith("{") ||
    template.adapter === "profile";
  if (!isMatching) {
    throw new Error(`${template.id}: expected matching endpoint catalog and revision`);
  }
}
function validateEnvironment(stdio: Endpoint["stdio"]): void {
  for (const mapping of Object.values(stdio ?? {})) {
    for (const key of Object.keys(mapping.env ?? {})) {
      checkProgramEnv(key, []);
    }
    for (const key of mapping.envPassthrough ?? []) {
      checkProgramEnv(key, []);
    }
  }
}

function pinLaunch(value: Endpoint, timeoutMs: number): Endpoint {
  const { catalog, actions, cleanupMs } = value;
  const template = launch(value.template);
  checkCatalog(template, catalog);
  const { stdio } = pinStdio(value);
  const { prompts } = pinPrompts(value);
  validateEnvironment(stdio);
  const { adapter, revision } = catalog;
  if (!Number.isSafeInteger(cleanupMs) || cleanupMs < 1 || !Number.isSafeInteger(timeoutMs + cleanupMs)) {
    throw new Error(`${template.id}: expected bounded endpoint cleanup`);
  }
  if (!(Array.isArray(actions) && actions.every(named)) || new Set(actions).size !== actions.length) {
    throw new Error(`${template.id}: expected distinct endpoint actions`);
  }
  validateEndpointOutcomes(value);
  const timeouts = pinEndpointTimeouts(value, cleanupMs);
  return {
    template,
    catalog: { adapter, revision },
    actions: actions.toSorted(),
    ...(stdio && { stdio }),
    ...(prompts && { prompts }),
    cleanupMs,
    ...(value.outcomes && { outcomes: value.outcomes }),
    ...(timeouts !== undefined && { timeouts }),
    ...(value.signals !== undefined && { signals: bindingRules(template.id, value.signals) }),
  };
}

function pin(value: Endpoint, timeoutMs: number): Endpoint {
  const keys = ["template", "catalog", "actions", "cleanupMs"];
  if (value.confinement !== undefined) {
    keys.push("confinement");
  }
  if (value.outcomes !== undefined) {
    keys.push("outcomes");
  }
  if (value.timeouts !== undefined) {
    keys.push("timeouts");
  }
  if (value.prompts !== undefined) {
    keys.push("prompts");
  }
  if (value.signals !== undefined) {
    keys.push("signals");
  }
  if (value.stdio !== undefined) {
    keys.push("stdio");
  }
  fields(value, keys);
  const base = pinLaunch(value, timeoutMs);
  if (value.confinement !== undefined) {
    return pinConfinement(base, value.confinement);
  }
  const { template, catalog } = base;
  if (template.argv[0] === confined || template.adapter === confined || catalog.adapter === confined) {
    throw new Error("Reserved endpoint requires confinement");
  }
  return base;
}

function matchEndpoint(endpoint: Endpoint, declared: Endpoint, objective: CheckObjective): void {
  const aliases = new Set((objective.routes ?? []).map((route) => route.redirect ?? route.intercept));
  const original = { ...endpoint, actions: endpoint.actions.filter((action) => !aliases.has(action)) };
  const candidate = JSON.stringify(pin(declared, objective.timeoutMs));
  if (candidate !== JSON.stringify(endpoint) && candidate !== JSON.stringify(original)) {
    throw new Error("Endpoint does not match the launch objective");
  }
}

function requireActions(endpoint: Endpoint, objective: CheckObjective, requests: ReadonlySet<string>): void {
  const managed = (action: string): boolean => objective.contract?.effects[action]?.caller !== true;
  const required = new Set([...requests].filter(managed));
  for (const duty of objective.duties ?? []) {
    required.add(duty.action);
  }
  for (const route of objective.routes ?? []) {
    const target = route.redirect ?? route.intercept;
    if (target !== undefined && managed(target)) {
      required.add(target);
    }
  }
  for (const action of required) {
    if (reservedAction(action) || !endpoint.actions.includes(action)) {
      throw new Error(`${endpoint.template.id}: reserved or missing endpoint action ${action}`);
    }
  }
  if (required.size !== endpoint.actions.length) {
    throw new Error(`${endpoint.template.id}: unused endpoint actions`);
  }
}

/** Only the independently admitted objective can authorize an executable and its ordinary actions. */
function endpointFor(
  objective: CheckObjective,
  requests: ReadonlySet<string>,
  declared?: Endpoint,
): Endpoint | undefined {
  checkObservations(objective);
  checkStdio(objective);
  checkPrompts(objective);
  if (objective.endpoint === undefined) {
    if (declared !== undefined) {
      throw new Error("Supply the endpoint in the independent objective");
    }
    return undefined;
  }
  const endpoint = pin(objective.endpoint, objective.timeoutMs);
  if (endpoint.confinement?.provider === "wasm-v1" && objective.action !== "transform") {
    throw new Error("Confined endpoints only accept transform");
  }
  if (declared !== undefined) {
    matchEndpoint(endpoint, declared, objective);
  }
  requireActions(endpoint, objective, requests);
  return endpoint;
}

export { endpointFor, pin, pinConfined };
