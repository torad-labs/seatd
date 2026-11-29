import type { ChannelArguments, WaitForArguments } from "@seatd/protocol/verb-channels";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { ChannelService } from "./channels.service.ts";

type ChannelsContext = VerbContext<ChannelsVerbPorts>;

/** Answers once the channel is signaled or the deadline passes, whichever is first; neither is a refusal. */
async function runWaitFor(context: ChannelsContext, args: WaitForArguments): Promise<VerbReply> {
  const isSignaled = await context.features.channels.wait(args.channel, args.timeoutMs);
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
  readonly waitFor: VerbHandler<WaitForArguments, VerbReply>;
  readonly signalChannel: VerbHandler<ChannelArguments, VerbReply>;
}

export function channelsVerbs(features: ChannelsVerbPorts): ChannelsVerbs {
  return {
    waitFor: handlerOf(features, { run: runWaitFor }),
    signalChannel: handlerOf(features, { run: runSignalChannel }),
  };
}
