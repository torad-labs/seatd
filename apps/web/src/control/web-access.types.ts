export type WebAccessMode = "watch" | "control";

export interface WebGrant {
  readonly role: string;
  readonly mode: WebAccessMode;
  readonly expiresAt: number;
}

export interface WebLink extends WebGrant {
  readonly url: string;
}

export interface WebSession extends WebGrant {
  readonly credential: string;
}

export interface WebLinkOptions {
  readonly rootDir: string;
  readonly role?: string;
  readonly isControl?: boolean;
}

export interface WebRevokeOptions {
  readonly rootDir: string;
}
