import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as readline from "node:readline";

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface SapRuntimeConfig {
  nodePath: string;
  mcpServerPath: string;
  leanTools: boolean;
  sapUrl: string;
  sapClient: string;
  sapSysnr: string;
  sapUser: string;
  sapPassword: string;
  tlsVerify: boolean;
}

export class McpStdioClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private initialized = false;
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly recentStderr: string[] = [];

  constructor(private readonly config: SapRuntimeConfig, private readonly timeoutMs = 60_000) {}

  async start(): Promise<void> {
    if (this.proc && !this.proc.killed && this.initialized) return;
    const args = [this.config.mcpServerPath];
    if (this.config.leanTools) args.push("--lean");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SAP_URL: this.config.sapUrl,
      SAP_CLIENT: this.config.sapClient,
      SAP_SYSNR: this.config.sapSysnr,
      SAP_USER: this.config.sapUser,
      SAP_TLS_VERIFY: String(this.config.tlsVerify),
      ABAPKIT_LEAN_TOOLS: String(this.config.leanTools),
      ABAPKIT_SKIP_BOOT_PROBE: "1",
    };
    if (this.config.sapPassword) env.SAP_PASSWORD = this.config.sapPassword;

    this.proc = spawn(this.config.nodePath || "node", args, { env, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stderr.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (this.recentStderr.length >= 80) this.recentStderr.shift();
        this.recentStderr.push(line);
      }
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = typeof msg.id === "number" ? msg.id : -1;
      const entry = this.pending.get(id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.resolve(msg);
      }
    });

    this.proc.on("exit", (code) => {
      const errSuffix = this.recentStderr.length ? `\nRecent stderr:\n${this.recentStderr.slice(-15).join("\n")}` : "";
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`MCP server exited unexpectedly (code=${code})${errSuffix}`));
      }
      this.pending.clear();
      this.initialized = false;
      this.proc = null;
    });

    await this.sendRequest("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "abapkit-vscode", version: "1.0.0" },
    });
    this.sendNotification("notifications/initialized", {});
    this.initialized = true;
  }

  async listTools(): Promise<McpTool[]> {
    await this.start();
    const resp = await this.sendRequest("tools/list", {});
    const result = (resp.result ?? {}) as { tools?: Array<Record<string, unknown>> };
    return (result.tools ?? []).map((t) => ({
      name: String(t.name ?? ""),
      description: String(t.description ?? ""),
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
    }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    await this.start();
    const resp = await this.sendRequest("tools/call", { name, arguments: args ?? {} });
    if (resp.error) {
      return `ERROR: ${JSON.stringify(resp.error)}`;
    }
    const result = (resp.result ?? {}) as { content?: Array<{ text?: string }> };
    return (result.content ?? []).map((c) => c.text ?? "").join("\n");
  }

  private sendRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (!this.proc) return reject(new Error("MCP server is not running."));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const errSuffix = this.recentStderr.length ? `\nRecent stderr:\n${this.recentStderr.slice(-10).join("\n")}` : "";
        reject(new Error(`MCP request '${method}' timed out after ${this.timeoutMs / 1000}s${errSuffix}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.proc) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  close(): void {
    this.initialized = false;
    this.rl?.close();
    this.rl = null;
    if (this.proc) {
      this.proc.kill();
      this.proc = null;
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("MCP client closed."));
    }
    this.pending.clear();
  }
}
