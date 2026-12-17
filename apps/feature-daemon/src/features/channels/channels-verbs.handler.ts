import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ChannelArguments, WaitForArguments } from "@seatd/protocol/verb-channels";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { claimOnce, type HandedReply } from "#kernel/reply-handover.ts";
import {
  handlerOf,
  type VerbContext,
  type VerbHandler,
  type WaitingVerbContext,
  type WaitingVerbHandler,
  waitingHandlerOf,
} from "#kernel/verb-handler.ts";
import type { ChannelService } from "./channels.service.ts";

/** A wait's answer: unsignaled, or signaled with the signal handed to the connection that writes the reply. */
type WaitForAnswer = VerbReply | HandedReply<JsonObject>;

type ChannelsContext = VerbContext<ChannelsVerbPorts>;

/**
 * Answers once the channel is signaled or the deadline passes, whichever is first; neither is a refusal. A wait
 * whose connection closes first ends then, unsignaled, and no one hears it. A signaled answer hands the signal to
 * the connection, which delivers it by writing the reply or returns it to the channel when it cannot.
 */
async function runWaitFor(
  context: WaitingVerbContext<ChannelsVerbPorts>,
  args: WaitForArguments,
): Promise<WaitForAnswer> {
  const end = await context.features.channels.wait(args.channel, {
    timeoutMs: args.timeoutMs,
    lifetime: context.connectionLost,
  });
  if (!end.isSignaled) {
    return { kind: "reply", result: { channel: args.channel, signaled: false } };
  }
  return {
    kind: "handedReply",
    result: { channel: args.channel, signaled: true },
    handover: claimOnce(end.handover),
  };
}

/** Answers at once how many waits the signal woke, whatever becomes of their replies. */
function runSignalChannel(context: ChannelsContext, args: ChannelArguments): Promise<VerbReply> {
  const woken = context.features.channels.signal(args.channel);
  return Promise.resolve({ kind: "reply", result: { channel: args.channel, woken } });
}

/** The channels block: the daemon's named channels, which a caller waits on and another signals. */
export interface ChannelsVerbPorts {
  readonly channels: ChannelService;
}

/** The channels block's verbs, keyed by the protocol table's names. */
export interface ChannelsVerbs {
  readonly waitFor: WaitingVerbHandler<WaitForArguments, WaitForAnswer>;
  readonly signalChannel: VerbHandler<ChannelArguments, VerbReply>;
}

export function channelsVerbs(features: ChannelsVerbPorts): ChannelsVerbs {
  return {
    waitFor: waitingHandlerOf(features, { run: runWaitFor }),
    signalChannel: handlerOf(features, { run: runSignalChannel }),
  };
}
