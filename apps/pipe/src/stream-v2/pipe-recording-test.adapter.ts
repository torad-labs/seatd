import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import type { AdapterFact, Fields, InterfaceName } from "@seatd/protocol/pipe-interfaces.types";
import { isAdapterCatalog, isCatalogFact, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { CORE, isCoreName, isName } from "@seatd/protocol/pipe-interfaces-core";
import type { RecordedProtocolLine } from "@seatd/protocol/pipe-recording";
import { PipeStreamV2Decoder } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { readLaunchProfile } from "../adapters/host-files/pipe-profile-file.adapter.ts";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import { watchAdapterProfile } from "../adapters-v2/pipe-profile.adapter.ts";
import { parseRecordedCorpus } from "../pipe/pipe-protocol-corpus.policy.ts";
import { openTranslator } from "../translators-v2/pipe-translator.service.ts";
import { selectTranslator } from "../translators-v2/pipe-translator-profile.adapter.ts";
import { Replay } from "./pipe-replay.service.ts";
import { ReplayTranslation, type Source } from "./pipe-replay-translation.service.ts";

interface Recording {
  frames: readonly PipeStreamV2Frame[];
  corpus: readonly RecordedProtocolLine[];
  actor: string;
}
const BUILT_INS = new Set(["acp", "agy", "codex", "claude-stream", "desktop", "filter", "passthrough"]);
const LF = 10;
function recording(bytes: Uint8Array): Recording {
  const first: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, bytes.indexOf(LF))));
  if (isObject(first) && isName(first.dir)) {
    const corpus = parseRecordedCorpus(new TextDecoder().decode(bytes));
    return { corpus, frames: [], actor: corpus[0]?.seat ?? "host" };
  }
  const decoder = new PipeStreamV2Decoder();
  const { frames } = decoder.push(bytes);
  const end = decoder.finish();
  if (
    end.failure !== undefined ||
    end.omittedPrefixCount !== 0 ||
    !end.isSealed ||
    end.hasGap ||
    frames[0]?.seq !== 1
  ) {
    throw new Error("expected a complete sealed journal without omissions");
  }
  return { frames, corpus: [], actor: frames.find((entry) => entry.kind === "action")?.sender ?? "host" };
}

function conformance(adapter: PipeAdapter, facts: readonly AdapterFact[], isStrict: boolean): void {
  const { catalog } = adapter;
  const seen = new Set<InterfaceName>();
  for (const fact of facts) {
    if (isCoreName(fact.name) && fact.name !== "queue") {
      seen.add(CORE[fact.name]);
    }
  }
  const interfaces = catalog.interfaces.filter((claim) => isStrict || claim.includes("/") || seen.has(claim));
  if (facts.length === 0 || facts.some((fact) => !isCatalogFact(fact, catalog))) {
    throw new Error("missing facts or fact outside profile catalog");
  }
  const verdict = verifyInterfaceConformance(facts, interfaces);
  if (!verdict.ok) {
    throw new Error(`conformance at fact ${verdict.index}: ${verdict.reason}`);
  }
  process.stdout.write(
    `${JSON.stringify({ facts: facts.length, interfaces, unchecked: verdict.unchecked, unexercised: catalog.interfaces.filter((name) => !interfaces.includes(name)) })}\n`,
  );
}

async function replayTranslator(spec: unknown, adapter: Source, trace: Recording): Promise<void> {
  const translator = await selectTranslator(spec, undefined, adapter.catalog.adapter);
  const { frames, corpus, actor } = trace;
  const sessionId = corpus[0]?.cliSessionId ?? frames[0]?.source ?? "replay";
  try {
    const opened = await openTranslator(translator, {
      source: sessionId,
      sessionId,
      actor,
      catalog: adapter.catalog,
      generation: 1,
    });
    if (!opened.ok) {
      throw new Error(opened.negotiation.reason);
    }
    const replay = new ReplayTranslation(adapter, opened.session, (bytes) => {
      process.stdout.write(bytes);
    });
    if (corpus.length > 0) {
      await replay.compare(corpus, opened.initial);
    } else {
      await replay.replay(frames, opened.initial);
    }
  } finally {
    await translator.close();
  }
}

function optionsOf(name: string, isAdapter: boolean): Fields {
  if (!BUILT_INS.has(name)) {
    const profile = readLaunchProfile(name);
    if (!isObject(profile)) {
      throw new Error("expected a profile object");
    }
    return profile;
  }
  if (isAdapter) {
    return { pipeAdapter: name };
  }
  return { pipeAdapter: "claude-stream", pipeTranslator: name };
}

function recordedSource(frames: readonly PipeStreamV2Frame[], spec: unknown): Source {
  const header = frames.find((frame) => frame.kind === "catalog");
  if (header === undefined) {
    throw new Error("missing catalog");
  }
  const { adapter, facts, actions, interfaces } = header;
  if (isObject(spec) && isAdapterCatalog(spec.catalog)) {
    if (spec.catalog.adapter !== adapter) {
      throw new Error("profile does not match the recorded adapter");
    }
    return { catalog: spec.catalog };
  }
  const fact = frames.find((frame) => frame.kind === "fact");
  const catalog = {
    adapter,
    interfaces,
    facts,
    actions,
    revision: fact?.revision ?? String(header.catalogRev),
    evidenceKinds: ["protocol", "transcript", "process", "read", "inferred"],
  };
  if (!isAdapterCatalog(catalog)) {
    throw new Error("invalid recorded catalog");
  }
  return { catalog };
}

async function testRecording(args: readonly string[]): Promise<0 | 1 | 2> {
  const [kind, , name, path, flag] = args;
  if (name === undefined || path === undefined || (flag !== undefined && flag !== "--conformance")) {
    process.stderr.write("usage: seatd-pipe adapter|translator test PROFILE RECORDING [--conformance]\n");
    return 2;
  }
  try {
    const trace = recording(await Bun.file(path).bytes());
    const profile = optionsOf(name, kind === "adapter");
    if (kind === "translator" && trace.frames.length > 0) {
      await replayTranslator(
        profile.pipeTranslator,
        recordedSource(trace.frames, profile.pipeAdapter),
        trace,
      );
      return 0;
    }
    const subscription = watchAdapterProfile({
      read: () => profile,
      rejected(error: unknown): void {
        throw error;
      },
    });
    let adapter: PipeAdapter | undefined;
    try {
      adapter = await subscription.open(trace.actor);
      if (adapter === undefined) {
        throw new Error("recording requires a pipeAdapter");
      }
      if (kind === "adapter") {
        conformance(
          adapter,
          await new Replay(adapter, trace.actor).replay(trace.frames),
          flag === "--conformance",
        );
      } else {
        await replayTranslator(profile.pipeTranslator, adapter, trace);
      }
      return 0;
    } finally {
      subscription.close();
      await adapter?.driver.close();
    }
  } catch (error) {
    process.stderr.write(`seatd-pipe: recording failed: ${String(error)}\n`);
    return 1;
  }
}

export { testRecording };
