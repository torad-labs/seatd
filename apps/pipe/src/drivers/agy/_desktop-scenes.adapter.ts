import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Client } from "../../stream/_desktop-mock.adapter.ts";
/** Only the isolated construction is available here. Supplied stimuli never represent native observations. */
import { desktopMock, type Exchange } from "../../stream/_desktop-mock.adapter.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { answers, callbacks, requests, user, variants } from "../../translators/_desktop-cases.ts";
import { a, opener, session, uuid } from "../../translators/_desktop-samples.ts";
import type { Click, Trace } from "../../translators/_desktop-steering.ts";
import { clickCases, clickTrace } from "../../translators/_desktop-steering.ts";
import { routing } from "../../translators/desktop-events.policy.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import { readDesktopOutput, replyToDesktopCallback } from "../../translators/desktop-wire.policy.ts";
import { decodeLine } from "./_desktop-stdio.adapter.ts";
import { DirectAgy } from "./agy-direct.adapter.ts";
import type { BoundaryRead } from "./agy-direct.types.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

const REVIEW_HOOK = "PreToolUse";
interface Effect {
  label: string;
  value: BoundaryRead | JsonRecord;
}
interface HookCase {
  gone: PromiseWithResolvers<void>;
  frame: JsonRecord | undefined;
}
interface Scene {
  adapter: DirectAgy;
  client: Client;
  routes: DirectHooks;
  owner: string;
  id(): string;
  effects: Effect[];
  host: ReturnType<typeof callbacks>;
  controls: ReturnType<typeof requests>;
  trace: (Trace & { config: Click })[];
  raw(label: string, frame: JsonRecord): void;
  hook(label: string, payload: JsonRecord): HookCase;
  send: Client["send"];
}
const order = { owner: 99, child: 98, sibling: 97, foreign: 77, launch: 601, invalid: 602, init: 610 };
function setup(root: string): Scene {
  let next = 5000;
  const id = (): string => {
    next += 1;
    return uuid(next);
  };
  const effects: { label: string; value: BoundaryRead | JsonRecord }[] = [];
  const owner = uuid(order.owner);
  const adapter = new DirectAgy({
    opening: { conversation: undefined },
    binary: "agy",
    hookDirectory: "<private-hooks>",
    uuid: id,
    capture: (value: BoundaryRead): void => {
      effects.push({ label: last().label, value });
    },
  });
  const client = desktopMock(adapter, root, session, id);
  function last(): Exchange {
    const r = client.records.at(-1);
    if (!r) {
      throw new Error("missing observation context");
    }
    return r;
  }
  const { routes } = adapter;
  if (!routes) {
    throw new Error("binding missing");
  }
  const trace = clickCases().map((config) => ({ config, ...clickTrace(config) }));
  const host = callbacks();
  const hook = supplyHook({ client, routes, owner, effects }, last);
  const raw = (label: string, frame: JsonRecord): void => {
    client.start(label).supplied = frame;
    adapter.line(JSON.stringify(frame), routes.observe);
  };
  return {
    adapter,
    client,
    routes,
    owner,
    id,
    effects,
    host,
    trace,
    raw,
    hook,
    send: client.send,
    controls: requests(),
  };
}
function supplyHook(
  { client, routes, owner, effects }: Pick<Scene, "client" | "routes" | "owner" | "effects">,
  last: () => Exchange,
): Scene["hook"] {
  return (label: string, payload: JsonRecord): HookCase => {
    const fixture = { conversationId: owner, ...payload };
    const event = client.start(label);
    event.supplied = fixture;
    const gone = Promise.withResolvers<void>();
    const received = hookRunOf({
      payload: fixture,
      gone: gone.promise,
      answer: (reply: JsonRecord): number =>
        effects.push({
          label: last().label,
          value: { channel: "hook", conversation: fixture.conversationId, reply },
        }),
    });
    if (!received) {
      throw new Error("unreadable supplied hook");
    }
    routes.take(received);
    return { gone, frame: event.output[0] };
  };
}
function launch(scene: Scene): void {
  const { adapter, routes, owner, controls, raw, send } = scene;
  send("before-init", user(a, "A"));

  for (const command of controls) {
    if (command.name === "initialize") {
      send(`out/${command.name}`, command);
    }
  }
  for (const [i, entry] of variants.entries()) {
    if (entry.type === "control_request" && entry.name === "initialize") {
      send(`variant/${i}`, entry);
    }
  }
  const opening = send("launch/settings", {
    type: "control_request",
    id: uuid(order.launch),
    name: "initialize",
    payload: {
      settings: { model: "example-model", effortLevel: "low" },
      additionalDirectories: ["./workspace"],
      hooks: { [REVIEW_HOOK]: [{ matcher: "view_file", hookCallbackIds: ["hook_0"], onFailure: "block" }] },
    },
  });
  if (opening.received?.kind !== "open" || !opening.received.review) {
    throw new Error("invalid registration");
  }
  if (!routes.review) {
    throw new Error("missing bound callback address");
  }
  send("launch/reject", {
    type: "control_request",
    id: uuid(order.invalid),
    name: "initialize",
    payload: { hooks: { [REVIEW_HOOK]: [{ matcher: "*", hookCallbackIds: ["h1", "h2"] }] } },
  });
  // No fake owner process. Bind an explicit identity fixture for cases requiring a session.
  adapter.opening = uuid(order.init);
  raw("launch/supplied-init", {
    event: "init",
    [desktopKeys.conversationId]: owner,
    init: {
      model: "example-model",
      cwd: "/synthetic",
      [desktopKeys.permissionMode]: "default",
      tools: ["read_file", "view_file", "ask_question"],
    },
  });
}
function wireLaunch(scene: Scene): void {
  launch(scene);
  const request = required(scene.client.records.find((r) => r.label === "launch/settings"));
  const command = decodeLine(required(request.serialized));
  if (
    command.kind !== "open" ||
    command.id !== request.received?.id ||
    command.review?.callback !== scene.routes.review?.callback
  ) {
    throw new Error("Desktop launch lost the callback address");
  }
}
function controlsOf(scene: Scene): void {
  const { client, id, controls, send } = scene;
  for (const command of controls) {
    if (command.name !== "initialize") {
      send(`out/${command.name}`, command);
    }
  }
  for (const [i, entry] of variants.entries()) {
    if (entry.type !== "control_request" || entry.name !== "initialize") {
      send(`variant/${i}`, entry);
    }
  }
  for (const [i, line] of [
    "{",
    "[]",
    "null",
    '{"type":"control_request","request":{"subtype":"get_usage"}}',
    '{"type":"control_request","request_id":"bad","request":{"subtype":"unknown_probe"}}',
    '{"type":"control_response","response":{}}',
    '{"type":"user","uuid":"bad","message":{"role":"assistant","content":"X"}}',
    '{"type":"control_request","request_id":"bad","request":{"subtype":"set_message_waiting","waiting":"false"}}',
    '{"type":"control_request","request_id":"bad","request":{"subtype":"update_queued_message","priority":"now"}}',
    '{"type":"control_response","response":{"subtype":"success","request_id":"bad","response":{"toolUseID":42,"behavior":"allow"}}}',
    '{"type":"control_request","request_id":"bad","request":{"subtype":"set_message_waiting","waiting":true,"messages":[{"uuid":"x","image_count":-1,"text":"x"}]}}',
  ].entries()) {
    client.malformed(`negative/${i}`, line);
  }
  for (const type of Object.keys(routing).filter((name) => !name.startsWith("remote_"))) {
    client.malformed(`reserved/${type}`, JSON.stringify({ type, [desktopKeys.requestId]: id() }));
  }
}
function callerCases(scene: Scene): void {
  const { adapter, client, host, trace, send } = scene;
  for (const ask of host) {
    const event = client.supply(`in/${ask.name}`, {
      kind: "hostRequest",
      name: ask.name,
      fields: ask.payload,
      id: ask.id,
    });
    if (
      event.output.length !== 1 ||
      readDesktopOutput(JSON.stringify(event.output[0]))?.variants[1] !== ask.name
    ) {
      throw new Error("callback projection mismatch");
    }
    send(`reply/${ask.name}`, replyToDesktopCallback(ask, answers[ask.name]));
  }
  // The only state injected here is a caller-owned address, never acceptance or execution.
  adapter.input = opener;
  for (const [i, series] of trace.entries()) {
    for (const [j, cmd] of series.sent.entries()) {
      send(`click/${i}/${j}`, cmd);
    }
  }
}

export type { Effect, HookCase, Scene };
export { callerCases, controlsOf, launch, order, setup, wireLaunch };
