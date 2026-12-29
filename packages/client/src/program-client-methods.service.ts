import type {
  ProgramCallOptions,
  ProgramCancelRequest,
  ProgramClient,
  ProgramJsonObject,
  ProgramJsonValue,
} from "./program-client.types.ts";

type CallFn = (
  action: string,
  fields?: ProgramJsonObject,
  options?: ProgramCallOptions,
) => Promise<ProgramJsonValue>;

type SendFn = (request: object, options?: ProgramCallOptions) => Promise<ProgramJsonValue>;

/** The client's methods that send one action and hand its reply back as it came. */
function buildActionMethods(call: CallFn): Omit<ProgramClient, "socketPath" | "call" | "deltas" | "ack"> {
  const send =
    (action: string): SendFn =>
    (request: object, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call(action, { ...request }, options);
  return {
    run: send("run"),
    batch: send("batch"),
    observe: send("observe"),
    receipt: send("receipt"),
    reconcile: send("reconcile"),
    answer: send("answer"),
    recover: send("recover"),
    take: send("take"),
    show: send("show"),
    list: (options?: ProgramCallOptions): Promise<ProgramJsonValue> => call("list", {}, options),
    // The daemon reads a cancel that names a port as a child's, so a run's own cancel sends its id alone.
    cancel: ({ id }: ProgramCancelRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("cancel", { id }, options),
    cancelChild: send("cancel"),
    replay: send("replay"),
    menu: send("menu"),
    select: send("select"),
    decisions: send("decisions"),
    subscribe: send("subscribe"),
    annotate: send("annotate"),
    revoke: send("revoke"),
    awakeable: send("awakeable"),
    keyed: send("keyed"),
    resetWorkspace: send("resetWorkspace"),
    inspect: send("inspect"),
    inventory: (options?: ProgramCallOptions): Promise<ProgramJsonValue> => call("inventory", {}, options),
    archive: send("archive"),
    withdraw: send("withdraw"),
    abandon: send("abandon"),
    cursors: send("cursors"),
    project: send("project"),
    attach: send("attach"),
    links: send("links"),
    prepare: send("prepare"),
    ready: send("ready"),
    barrier: send("barrier"),
    activate: send("activate"),
    trigger: send("trigger"),
  };
}

export { buildActionMethods, type CallFn };
