interface Row {
  readonly root: string;
  readonly task: string;
  readonly call: string;
  readonly category: "command" | "agent";
}

export type { Row };
