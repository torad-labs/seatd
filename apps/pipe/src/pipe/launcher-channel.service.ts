import { type ClientFailure, protocolFailure } from "@seatd/client/client-failure";
import type { CallOptions, SeatdClient } from "@seatd/client/seatd-client";
import { channelKey, openMessage, sealMessage } from "@seatd/host/private-channel";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { adoptionOf, launcherContext } from "@seatd/protocol/launcher-proof";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { isVerbName, VERB_TABLE } from "@seatd/protocol/verbs";

interface Launch {
  readonly key: CryptoKey;
  generation: number;
}

function launchOperation(verb: string): boolean {
  if (!isVerbName(verb)) {
    return verb === "fleetMeter";
  }
  const { access } = VERB_TABLE[verb];
  return access.callers === "everyone" && access.launcher !== undefined;
}

function generationOf(verb: string, args: JsonObject, generation: number): number {
  const adoption = adoptionOf(args);
  if (verb === "pipeSpawn" || (verb === "pipeReport" && args.event === "replaced")) {
    const next = adoption?.replacement ?? args.replacement;
    if (typeof next === "number") {
      return next;
    }
  }
  return generation;
}

interface Channel {
  readonly send: SeatdClient["call"];
  readonly challenge: string;
  readonly secret: string;
  readonly launches: Map<string, Launch>;
  serial: number;
  previous: Promise<void>;
}

interface RequestProof {
  readonly key: CryptoKey;
  readonly context: string;
  readonly generation: number;
  readonly pending: Promise<Result<JsonValue, ClientFailure>>;
}

async function enqueue(
  channel: Channel,
  verb: string,
  args: JsonObject,
  launch: Launch | undefined,
): Promise<RequestProof> {
  const turn = channel.previous;
  const done = Promise.withResolvers<void>();
  channel.previous = done.promise;
  await turn;
  try {
    channel.serial += 1;
    const { serial, challenge, send } = channel;
    const generation = generationOf(verb, args, launch?.generation ?? 0);
    const fields: JsonObject = { ...args, launcherGeneration: generation };
    const context = launcherContext(challenge, { serial, verb, args: fields });
    const key = launch?.key ?? (await channelKey(channel.secret));
    const proof = await sealMessage(key, { context, text: "" });
    const pending = send<JsonValue>(verb, {
      args: { ...fields, launcherProof: { serial, proof } },
      read: (value: JsonValue) => ok(value),
    });
    return { key, generation, context, pending };
  } finally {
    done.resolve();
  }
}

async function receive(request: RequestProof): Promise<Result<JsonValue, ClientFailure>> {
  const answer = await request.pending;
  if (!answer.ok) {
    return answer;
  }
  let text: string | undefined;
  if (isJsonObjectValue(answer.value) && typeof answer.value.launcherReply === "string") {
    text = await openMessage(request.key, {
      context: `reply:${request.context}`,
      sealed: answer.value.launcherReply,
    });
  }
  if (text === undefined) {
    return err(protocolFailure("launcher reply did not match this request"));
  }
  return ok(JSON.parse(text));
}

async function callLauncher<Value>(
  channel: Channel,
  verb: string,
  options: CallOptions<Value>,
): Promise<Result<Value, ClientFailure>> {
  const { args } = options;
  if (args === undefined || !launchOperation(verb)) {
    return channel.send(verb, options);
  }
  const token = adoptionOf(args)?.token ?? args.token;
  const fresh = verb === "pipeSpawn" && args.adopt === undefined;
  let launch: Launch | undefined;
  if (typeof token === "string") {
    launch = channel.launches.get(token);
  }
  if (!fresh && launch === undefined) {
    return err(protocolFailure("launcher binding missing; reconnect the original launcher"));
  }
  const request = await enqueue(channel, verb, args, launch);
  // The process has changed before its report goes out. An unanswered report must not roll the poller back.
  if (launch !== undefined && verb === "pipeReport" && args.event === "replaced") {
    launch.generation = Math.max(launch.generation, request.generation);
  }
  const answer = await receive(request);
  if (!answer.ok) {
    return answer;
  }
  const { value: result } = answer;
  const read = options.read(result);
  if (!read.ok) {
    return err(protocolFailure(read.error.reason));
  }
  const { key, generation } = request;
  if (fresh && isJsonObjectValue(result) && typeof result.token === "string") {
    channel.launches.set(result.token, { key, generation });
  } else if (launch !== undefined) {
    launch.generation = Math.max(launch.generation, generation);
  }
  return ok(read.value);
}

/** Private to the launcher: neither the CLI nor a gateway can forward a call to this signer. */
export function launcherConnections(): (client: SeatdClient, secret: string) => SeatdClient {
  const launches = new Map<string, Launch>();
  return (client: SeatdClient, secret: string): SeatdClient => {
    const { launcherChallenge: challenge } = client.hello;
    if (challenge !== undefined) {
      const channel: Channel = {
        launches,
        challenge,
        secret,
        send: client.call.bind(client),
        serial: 0,
        previous: Promise.resolve(),
      };
      client.call = <Value>(
        verb: string,
        options: CallOptions<Value>,
      ): Promise<Result<Value, ClientFailure>> => callLauncher(channel, verb, options);
    }
    return client;
  };
}
