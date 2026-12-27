import http from "node:http";
import { randomUUID } from "node:crypto";
import { AsyncLock } from "./lock.js";
import type { BridgeCommand, BridgeResult, StudioHeartbeat, StudioStatus } from "./types.js";

export const STUDIO_NOT_CONNECTED_ERROR =
  "Roblox Studio plugin not connected — enable MCP Bridge in Studio Plugins tab";

interface PendingWaiter {
  res: http.ServerResponse;
  timer: NodeJS.Timeout;
  settled: boolean;
}

interface InFlightCommand {
  op: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export interface BridgeServerOptions {
  host?: string;
  port?: number;
  pollTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  maxBodyBytes?: number;
}

export class BridgeServer {
  private readonly host: string;
  private readonly port: number;
  private readonly pollTimeoutMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly maxBodyBytes: number;
  readonly visualLock = new AsyncLock();

  private server: http.Server | null = null;
  private pending: BridgeCommand[] = [];
  private waiters: Set<PendingWaiter> = new Set();
  private inFlight: Map<string, InFlightCommand> = new Map();
  private lastHeartbeatMs = 0;
  private studioInfo: StudioHeartbeat | null = null;
  private actualPort = 0;

  constructor(options: BridgeServerOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 44771;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 20_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 10_000;
    this.maxBodyBytes = options.maxBodyBytes ?? 16 * 1024 * 1024;
  }

  getAddress(): { host: string; port: number } {
    return { host: this.host, port: this.actualPort || this.port };
  }

  isConnected(): boolean {
    if (this.waiters.size > 0) {
      return true;
    }
    if (this.lastHeartbeatMs === 0) {
      return false;
    }
    return Date.now() - this.lastHeartbeatMs <= this.heartbeatTimeoutMs;
  }

  getStatus(): StudioStatus {
    const connected = this.isConnected();
    const ageMs = this.lastHeartbeatMs > 0 ? Date.now() - this.lastHeartbeatMs : undefined;
    return {
      connected,
      placeName: this.studioInfo?.placeName,
      placeId: this.studioInfo?.placeId,
      sessionId: this.studioInfo?.sessionId,
      studioVersion: this.studioInfo?.studioVersion,
      lastHeartbeatMs: this.lastHeartbeatMs || undefined,
      ageMs,
      pendingCommands: this.pending.length,
      inFlightCommands: this.inFlight.size,
    };
  }

  async start(): Promise<void> {
    if (this.server) {
      return;
    }
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.host, () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.actualPort = addr.port;
        }
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      if (!waiter.settled && !waiter.res.headersSent) {
        waiter.settled = true;
        waiter.res.writeHead(204);
        waiter.res.end();
      }
    }
    this.waiters.clear();

    for (const [id, entry] of this.inFlight) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Bridge server stopped while executing ${entry.op} (${id})`));
    }
    this.inFlight.clear();
    this.pending = [];

    if (!this.server) {
      return;
    }
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }

  async sendCommand<T = unknown>(
    op: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    if (!this.isConnected()) {
      throw new Error(STUDIO_NOT_CONNECTED_ERROR);
    }

    const id = randomUUID();
    const command: BridgeCommand = { id, op, payload };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.inFlight.delete(id);
        const idx = this.pending.findIndex((c) => c.id === id);
        if (idx !== -1) {
          this.pending.splice(idx, 1);
        }
        if (!this.isConnected()) {
          reject(new Error(STUDIO_NOT_CONNECTED_ERROR));
        } else {
          reject(new Error(`Studio command '${op}' timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      this.inFlight.set(id, {
        op,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const waiter = this.dequeueWaiter();
      if (waiter) {
        this.sendJson(waiter.res, 200, command);
      } else {
        this.pending.push(command);
      }
    });
  }

  private dequeueWaiter(): PendingWaiter | null {
    for (const waiter of this.waiters) {
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      if (!waiter.settled && !waiter.res.destroyed && !waiter.res.headersSent) {
        waiter.settled = true;
        return waiter;
      }
    }
    return null;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;

    try {
      if (req.method === "GET" && pathname === "/poll") {
        this.handlePoll(req, res, url);
        return;
      }
      if (req.method === "POST" && pathname === "/result") {
        await this.handleResult(req, res);
        return;
      }
      if (req.method === "POST" && pathname === "/heartbeat") {
        await this.handleHeartbeat(req, res);
        return;
      }
      if (req.method === "GET" && pathname === "/status") {
        this.sendJson(res, 200, this.getStatus());
        return;
      }
      this.sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.sendJson(res, 400, { error: message });
    }
  }

  private handlePoll(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    this.lastHeartbeatMs = Date.now();
    const placeName = url.searchParams.get("placeName");
    const placeIdRaw = url.searchParams.get("placeId");
    if (placeName !== null) {
      const placeId = placeIdRaw !== null ? Number(placeIdRaw) : (this.studioInfo?.placeId ?? 0);
      this.studioInfo = {
        ...this.studioInfo,
        placeName,
        placeId: Number.isFinite(placeId) ? placeId : 0,
      };
    }

    const next = this.pending.shift();
    if (next) {
      this.sendJson(res, 200, next);
      return;
    }

    const waiter: PendingWaiter = {
      res,
      settled: false,
      timer: setTimeout(() => {
        if (waiter.settled) {
          return;
        }
        waiter.settled = true;
        this.waiters.delete(waiter);
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(204);
          res.end();
        }
      }, this.pollTimeoutMs),
    };

    this.waiters.add(waiter);

    req.once("close", () => {
      if (waiter.settled) {
        return;
      }
      waiter.settled = true;
      clearTimeout(waiter.timer);
      this.waiters.delete(waiter);
    });
  }

  private async handleResult(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.lastHeartbeatMs = Date.now();
    const body = (await this.readJson(req)) as Partial<BridgeResult>;
    if (!body || typeof body.id !== "string") {
      this.sendJson(res, 400, { error: "Missing string 'id' in result payload" });
      return;
    }

    const entry = this.inFlight.get(body.id);
    if (!entry) {
      this.sendJson(res, 200, { ok: true, ignored: true });
      return;
    }

    this.inFlight.delete(body.id);
    clearTimeout(entry.timer);

    if (body.ok) {
      entry.resolve(body.data);
    } else {
      entry.reject(new Error(typeof body.error === "string" ? body.error : `Studio error in '${entry.op}'`));
    }

    this.sendJson(res, 200, { ok: true });
  }

  private async handleHeartbeat(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = (await this.readJson(req)) as Partial<StudioHeartbeat>;
    this.lastHeartbeatMs = Date.now();
    this.studioInfo = {
      placeName: typeof body.placeName === "string" ? body.placeName : (this.studioInfo?.placeName ?? "Unknown Place"),
      placeId: typeof body.placeId === "number" ? body.placeId : (this.studioInfo?.placeId ?? 0),
      sessionId: typeof body.sessionId === "string" ? body.sessionId : this.studioInfo?.sessionId,
      studioVersion: typeof body.studioVersion === "string" ? body.studioVersion : this.studioInfo?.studioVersion,
      userId: typeof body.userId === "number" ? body.userId : this.studioInfo?.userId,
    };

    this.sendJson(res, 200, { ok: true, serverTime: this.lastHeartbeatMs });
  }

  private async readJson(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;

    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > this.maxBodyBytes) {
        throw new Error(`Request body exceeded ${this.maxBodyBytes} bytes`);
      }
      chunks.push(buf);
    }

    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) {
      return {};
    }
    return JSON.parse(raw);
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    });
    res.end(body);
  }
}
