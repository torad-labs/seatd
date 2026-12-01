interface NameValuePair {
  readonly name: string;
  readonly value: string;
}

interface RemoteMcpServer {
  readonly name: string;
  readonly type: "http" | "sse";
  readonly url: string;
  readonly headers: readonly NameValuePair[];
}

type AcpMcpServer =
  | RemoteMcpServer
  | {
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: readonly NameValuePair[];
    };

export type { AcpMcpServer, NameValuePair, RemoteMcpServer };
