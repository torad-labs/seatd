/** Discovery only. No raw launch settings, credential fields or application policy. */
interface ToolLookup {
  readonly mode: "force" | "on" | "off" | "default" | "unknown";
  readonly source:
    | "omitted"
    | "settings"
    | "managed"
    | "environment"
    | "initialize"
    | "managedInitialize"
    | "multiple";
  readonly upfrontKey: string;
}

export type { ToolLookup };
