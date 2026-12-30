interface Row {
  readonly root: string;
  readonly task: string;
  readonly call: string;
  readonly category: "command" | "agent";
}
interface Termination {
  readonly requests: Set<string>;
  readonly root: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

export type { Row, Termination };
