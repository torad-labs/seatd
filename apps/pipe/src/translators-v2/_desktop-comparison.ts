import { closeScene } from "../acp/_acp-interaction-scene.ts";
import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField } from "../acp/acp-json.policy.ts";
import { bridgeRoute, type DesktopRoute, translatorRoute } from "./_desktop-routes.ts";

/*
 * What Desktop is shown on one route beside the other, down to every field, and what each tells `agy`. Only ids and
 * times no two sessions share are left out, and how live text was cut into pieces.
 */

/** The ids of what a barrier has `agy` ask, which no scenario does. */
const FIRST_BARRIER = 900;
const NOT_READ = "notice agy's transcript has not been read in this session";

function word(value: JsonValue | undefined): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value ?? null);
}

/** One block of a message as a reader would say it. */
function blockLine(block: JsonRecord): string {
  switch (block.type) {
    case "text":
      return `text "${word(block.text)}"`;
    case "thinking":
      return `thinking "${word(block.thinking)}"`;
    case "tool_use":
      return `call ${word(block.id)} ${word(block.name)}`;
    case "tool_result":
      return `result of ${word(block.tool_use_id)} "${word(block.content)}"`;
    default:
      return word(block.type);
  }
}

function systemLine(line: JsonRecord): string {
  if (line.subtype === "session_state_changed") {
    return `state ${word(line.state)}`;
  }
  if (line.subtype === "informational") {
    return `notice ${word(line.content).split(",")[0]}`;
  }
  return word(line.subtype);
}

/** One thing Desktop was shown: how a reader would say it, and every field it came with. */
interface Shown {
  readonly line: string;
  readonly fields: JsonRecord;
}

/** Ids and times no two sessions share. Every other field is compared. */
const UNSHARED: ReadonlySet<string> = new Set([
  "uuid",
  "session_id",
  "duration_ms",
  "duration_api_ms",
  "message.id",
]);

function lineOf(frame: JsonRecord): string {
  switch (frame.type) {
    case "system":
      return systemLine(frame);
    case "user":
      return `echo ${word(frame.uuid)}`;
    case "control_request": {
      const request = recordField(frame, "request");
      return `card ${word(request?.tool_name)} ${word(request?.input)}`;
    }
    case "control_response": {
      const response = recordField(frame, "response");
      return `${word(response?.subtype)} for ${word(response?.request_id)}`;
    }
    case "command_lifecycle":
      return `${word(frame.state)} ${word(frame.command_uuid)}`;
    case "result":
      return `ended ${word(frame.user_message_uuid)} ${word(frame.subtype)}`;
    default:
      return word(frame.type);
  }
}

/** What one piece of a live message adds to what Desktop has on screen. */
function liveText(frame: JsonRecord): string {
  const event = recordField(frame, "event");
  const block = recordField(event, "content_block");
  const delta = recordField(event, "delta");
  if (event?.type === "content_block_start" && block?.type === "tool_use") {
    return `<${word(block.name)}>`;
  }
  return word(delta?.text ?? delta?.thinking ?? delta?.partial_json ?? "");
}

function shownIn(frame: JsonRecord): readonly Shown[] {
  if (frame.type === "control_request") {
    // The card's id is the route's own.
    return [{ line: lineOf(frame), fields: recordField(frame, "request") ?? {} }];
  }
  if (frame.type !== "assistant" && (frame.type !== "user" || frame.isReplay === true)) {
    return [{ line: lineOf(frame), fields: frame }];
  }
  // One frame may hold several blocks or one each, which Desktop reads alike.
  const { content: _, ...message } = recordField(frame, "message") ?? {};
  return arrayField(recordField(frame, "message"), "content")
    .filter(isJsonRecord)
    .map((block) => ({ line: blockLine(block), fields: { ...frame, message, block } }));
}

function shownOn(route: DesktopRoute): readonly Shown[] {
  const shown: Shown[] = [];
  let live = "";
  // Live text comes in as many pieces as `agy` sent, so what was streamed between two other frames is one line.
  const endLive = (): void => {
    if (live.length > 0) {
      shown.push({ line: `live ${live}`, fields: {} });
      live = "";
    }
  };
  for (const frame of route.shown) {
    if (frame.type === "stream_event") {
      live += liveText(frame);
    } else {
      endLive();
      shown.push(...shownIn(frame));
    }
  }
  endLive();
  return shown.filter(({ line }) => line !== NOT_READ);
}

function linesOf(route: DesktopRoute): readonly string[] {
  return shownOn(route).map(({ line }) => line);
}

/** Where two values differ, by path: `-` only the bridge has it, `+` only the translator, `~` they differ. */
function fieldGaps(bridge: JsonRecord, translator: JsonRecord, under = ""): readonly string[] {
  const keys = new Set([...Object.keys(bridge), ...Object.keys(translator)]);
  return [...keys].flatMap((key) => {
    const path = `${under}${key}`;
    const [ours, theirs] = [bridge[key], translator[key]];
    if (UNSHARED.has(path) || JSON.stringify(ours) === JSON.stringify(theirs)) {
      return [];
    }
    if (theirs === undefined) {
      return [`-${path}`];
    }
    if (ours === undefined) {
      return [`+${path}`];
    }
    if (isJsonRecord(ours) && isJsonRecord(theirs)) {
      return fieldGaps(ours, theirs, `${path}.`);
    }
    return [`~${path}`];
  });
}

interface Difference {
  /** What only one of the two shows, in the order Desktop would see it. */
  readonly gaps: readonly string[];
  /** What both show, but with other fields. */
  readonly fields: readonly string[];
}

/** The two lists side by side, by their longest common lines. */
function differences(bridge: readonly Shown[], translator: readonly Shown[]): Difference {
  const [first, ...rest] = bridge;
  if (first === undefined) {
    return { gaps: translator.map(({ line }) => `+ ${line}`), fields: [] };
  }
  const after = differences(rest, translator);
  const without = { gaps: [`- ${first.line}`, ...after.gaps], fields: after.fields };
  const at = translator.findIndex(({ line }) => line === first.line);
  const same = translator[at];
  if (same === undefined) {
    return without;
  }
  const beyond = differences(rest, translator.slice(at + 1));
  const gaps = [...translator.slice(0, at).map(({ line }) => `+ ${line}`), ...beyond.gaps];
  if (gaps.length > without.gaps.length) {
    return without;
  }
  const own = fieldGaps(first.fields, same.fields);
  if (own.length === 0) {
    return { gaps, fields: beyond.fields };
  }
  return { gaps, fields: [`${first.line}: ${own.join(" ")}`, ...beyond.fields] };
}

/** Everything `agy` was asked and told, but for the barriers a test puts between its lines. */
function toldAgy(route: DesktopRoute): readonly unknown[] {
  return route.scene.agys.flatMap(({ calls, replies }) => [
    ...calls.map(({ method, params }) => ({ method, params })),
    ...replies.filter(({ id }) => Number(id) < FIRST_BARRIER),
  ]);
}

interface Comparison extends Difference {
  /** What each told `agy`. */
  readonly told: { readonly bridge: readonly unknown[]; readonly translator: readonly unknown[] };
}

/** The same scenario on both routes. */
async function compared(scenario: (route: DesktopRoute) => Promise<void>): Promise<Comparison> {
  const bridge = await bridgeRoute();
  const translator = await translatorRoute();
  try {
    await scenario(bridge);
    await scenario(translator);
    const comparison = {
      ...differences(shownOn(bridge), shownOn(translator)),
      told: { bridge: toldAgy(bridge), translator: toldAgy(translator) },
    };
    await translator.gone?.();
    return comparison;
  } finally {
    await Promise.all([closeScene(bridge.scene), closeScene(translator.scene)]);
  }
}

export { compared, linesOf };
