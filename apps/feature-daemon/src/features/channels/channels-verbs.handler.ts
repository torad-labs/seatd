import type { ChannelArguments, WaitForArguments } from "@seatd/protocol/verb-channels";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import {
  handlerOf,
  type VerbContext,
  type VerbHandler,
  type WaitingVerbContext,
  type WaitingVerbHandler,
  waitingHandlerOf,
} from "#kernel/verb-handler.ts";
import type { ChannelService } from "./channels.service.ts";

type ChannelsContext = VerbContext<ChannelsVerbPorts>;

/**
 * Answers once the channel is signaled or the deadline passes, whichever is first; neither is a refusal. A wait
 * whose connection closes first ends then, unsignaled, and no one hears it.
 */
async function runWaitFor(
  context: WaitingVerbContext<ChannelsVerbPorts>,
  args: WaitForArguments,
): Promise<VerbReply> {
  const isSignaled = await context.features.channels.wait(args.channel, {
    timeoutMs: args.timeoutMs,
    lifetime: context.connectionLost,
  });
  return { kind: "reply", result: { channel: args.channel, signaled: isSignaled } };
}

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
  readonly waitFor: WaitingVerbHandler<WaitForArguments, VerbReply>;
  readonly signalChannel: VerbHandler<ChannelArguments, VerbReply>;
}

export function channelsVerbs(features: ChannelsVerbPorts): ChannelsVerbs {
  return {
    waitFor: waitingHandlerOf(features, { run: runWaitFor }),
    signalChannel: handlerOf(features, { run: runSignalChannel }),
  };
}
