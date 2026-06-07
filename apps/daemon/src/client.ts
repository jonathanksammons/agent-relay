import { readRuntimeInfo, type DaemonRuntimeInfo } from "./runtime.js";

export class DaemonClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface DaemonClientOptions {
  baseUrl?: string;
  token?: string;
  repoPath?: string;
}

export class DaemonClient {
  constructor(private readonly opts: Required<Pick<DaemonClientOptions, "baseUrl" | "token">>) {}

  static async fromRepo(repoPath: string): Promise<{ client: DaemonClient; info: DaemonRuntimeInfo }> {
    const info = await readRuntimeInfo(repoPath);
    if (!info) throw new DaemonClientError("daemon runtime file not found");
    return {
      info,
      client: new DaemonClient({ baseUrl: `http://${info.host}:${info.port}`, token: info.token }),
    };
  }

  async request<T>(method: string, path: string, body?: unknown, auth = method !== "GET"): Promise<T> {
    const res = await fetch(`${this.opts.baseUrl}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(auth ? { "x-agent-relay-token": this.opts.token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) {
      throw new DaemonClientError(json?.error ?? `daemon request failed (${res.status})`, res.status);
    }
    return json as T;
  }

  health(): Promise<unknown> {
    return this.request("GET", "/v1/health", undefined, false);
  }

  version(): Promise<unknown> {
    return this.request("GET", "/v1/version", undefined, false);
  }
}
