import * as crypto from "node:crypto";
import * as vscode from "vscode";
import { ByokLlmClient, defaultModelFor, detectProviderFromKey, type LlmProvider, type ModelInfo } from "./core/byokClient";
import { McpStdioClient } from "./core/mcpClient";
import { AgentOrchestrator } from "./core/orchestrator";
import type { ChatMode, UserApproval } from "./core/permissionPolicy";

const SECRET_API_KEY = "abapkit.llmApiKey";
const SECRET_SAP_PASSWORD = "abapkit.sapPassword";

export class AbapKitChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "abapkit.chatView";

  private view?: vscode.WebviewView;
  private readonly llm = new ByokLlmClient();
  private mcp: McpStdioClient | null = null;
  private orchestrator: AgentOrchestrator;
  private sessionApiKey = "";
  private provider: LlmProvider = "GEMINI";
  private baseUrl = "https://generativelanguage.googleapis.com";
  private models: ModelInfo[] = [];
  private selectedModel = "";
  private mode: ChatMode = "Edit";
  private busy = false;
  private lastPrompt = "";
  private readonly pendingApprovals = new Map<string, (choice: UserApproval) => void>();

  constructor(private readonly context: vscode.ExtensionContext) {
    this.orchestrator = new AgentOrchestrator(this.llm, null);
  }

  async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri],
    };

    const logoUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "icons", "abapkit-logo.svg"));
    webviewView.webview.html = this.getHtml(webviewView.webview, logoUri.toString());

    const savedKey = (await this.context.secrets.get(SECRET_API_KEY)) ?? "";
    if (savedKey) {
      this.sessionApiKey = savedKey;
      const det = detectProviderFromKey(savedKey);
      if (det) {
        this.provider = det.provider;
        this.baseUrl = det.baseUrl;
        this.selectedModel = defaultModelFor(det.provider);
      }
      void this.refreshModels();
    }

    webviewView.webview.onDidReceiveMessage((msg) => {
      void this.handleMessage(msg as Record<string, unknown>);
    });

    this.postState();
  }

  async sendExternalPrompt(prompt: string): Promise<void> {
    await vscode.commands.executeCommand("abapkit.chatView.focus");
    if (!this.view) return;
    await this.handleUserPrompt(prompt);
  }

  dispose(): void {
    this.llm.cancel();
    this.mcp?.close();
    this.mcp = null;
  }

  private async ensureMcp(): Promise<McpStdioClient | null> {
    const cfg = vscode.workspace.getConfiguration("abapkit");
    const sapUrl = cfg.get<string>("sapUrl", "").trim();
    if (!sapUrl) return null;
    if (this.mcp) return this.mcp;
    const sapPassword = (await this.context.secrets.get(SECRET_SAP_PASSWORD)) ?? "";
    this.mcp = new McpStdioClient({
      nodePath: cfg.get<string>("nodePath", "node"),
      mcpServerPath: cfg.get<string>("mcpServerPath", "C:\\Development\\abapkit-mcp\\dist\\src\\index.js"),
      leanTools: cfg.get<boolean>("leanTools", true),
      sapUrl,
      sapClient: cfg.get<string>("sapClient", "100"),
      sapSysnr: cfg.get<string>("sapSysnr", "00"),
      sapUser: cfg.get<string>("sapUser", ""),
      sapPassword,
      tlsVerify: cfg.get<boolean>("tlsVerify", true),
    });
    this.orchestrator = new AgentOrchestrator(this.llm, this.mcp);
    return this.mcp;
  }

  private resetMcp(): void {
    this.mcp?.close();
    this.mcp = null;
    this.orchestrator = new AgentOrchestrator(this.llm, null);
  }

  private async refreshModels(): Promise<void> {
    if (!this.sessionApiKey) return;
    try {
      this.models = await this.llm.discoverModels(this.provider, this.sessionApiKey, this.baseUrl);
      if (this.models.length && !this.models.some((m) => m.id === this.selectedModel)) {
        this.selectedModel = this.models[0].id;
      }
      this.postState();
    } catch (err) {
      this.post({ type: "status", text: `Model fetch failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  private async handleMessage(msg: Record<string, unknown>): Promise<void> {
    const type = String(msg.type ?? "");
    if (type === "send") {
      await this.handleUserPrompt(String(msg.text ?? ""));
    } else if (type === "stop") {
      this.orchestrator.cancel();
      for (const [, res] of this.pendingApprovals) res("DENY");
      this.pendingApprovals.clear();
      this.busy = false;
      this.post({ type: "busy", busy: false, status: "Stopped" });
    } else if (type === "newChat") {
      this.orchestrator.reset();
      this.post({ type: "clearFeed" });
      this.postState();
    } else if (type === "setMode") {
      const m = String(msg.mode ?? "Edit") as ChatMode;
      this.mode = ["Ask", "Edit", "Agent"].includes(m) ? m : "Edit";
      this.post({ type: "status", text: `Mode: ${this.mode}` });
    } else if (type === "setModel") {
      this.selectedModel = String(msg.model ?? "");
    } else if (type === "saveKey") {
      const key = String(msg.key ?? "").trim();
      const saveDefault = Boolean(msg.saveDefault);
      if (!key) return;
      this.sessionApiKey = key;
      const det = detectProviderFromKey(key);
      if (det) {
        this.provider = det.provider;
        this.baseUrl = det.baseUrl;
        this.selectedModel = defaultModelFor(det.provider);
      }
      if (saveDefault) await this.context.secrets.store(SECRET_API_KEY, key);
      await this.refreshModels();
      this.postState();
      this.post({ type: "status", text: `Key applied (${this.provider})` });
    } else if (type === "clearKey") {
      this.sessionApiKey = "";
      this.models = [];
      this.selectedModel = "";
      await this.context.secrets.delete(SECRET_API_KEY);
      this.postState();
      this.post({ type: "status", text: "Saved API key cleared" });
    } else if (type === "saveSap") {
      const cfg = vscode.workspace.getConfiguration("abapkit");
      await cfg.update("sapUrl", String(msg.url ?? "").trim(), vscode.ConfigurationTarget.Global);
      await cfg.update("sapClient", String(msg.client ?? "100").trim(), vscode.ConfigurationTarget.Global);
      await cfg.update("sapSysnr", String(msg.sysnr ?? "00").trim(), vscode.ConfigurationTarget.Global);
      await cfg.update("sapUser", String(msg.user ?? "").trim(), vscode.ConfigurationTarget.Global);
      await cfg.update("tlsVerify", Boolean(msg.tlsVerify), vscode.ConfigurationTarget.Global);
      const pw = String(msg.password ?? "");
      if (pw) await this.context.secrets.store(SECRET_SAP_PASSWORD, pw);
      this.resetMcp();
      this.postState();
      this.post({ type: "status", text: "SAP connection saved" });
    } else if (type === "refreshModels") {
      await this.refreshModels();
    } else if (type === "approvalResponse") {
      const id = String(msg.id ?? "");
      const choice = String(msg.choice ?? "DENY") as UserApproval;
      const fn = this.pendingApprovals.get(id);
      if (fn) {
        this.pendingApprovals.delete(id);
        fn(choice);
      }
    } else if (type === "applyCode") {
      await this.applyCodeToActiveEditor(String(msg.code ?? ""));
    } else if (type === "retry") {
      if (this.lastPrompt) await this.handleUserPrompt(this.lastPrompt);
    } else if (type === "continue") {
      await this.handleUserPrompt("Continue from where you stopped and finish all remaining steps, activation, and checks.");
    } else if (type === "attachEditor") {
      const ed = vscode.window.activeTextEditor;
      if (!ed) {
        this.post({ type: "status", text: "No active editor open" });
        return;
      }
      const sel = ed.selection;
      const text = sel && !sel.isEmpty ? ed.document.getText(sel) : ed.document.getText();
      const name = ed.document.fileName.split(/[\\/]/).pop() ?? "editor";
      this.post({ type: "attached", label: name, content: text.slice(0, 60_000) });
    }
  }

  private async applyCodeToActiveEditor(code: string): Promise<void> {
    const ed = vscode.window.activeTextEditor;
    if (!ed) {
      void vscode.window.showWarningMessage("Open an editor file first to apply code.");
      return;
    }
    const edit = new vscode.WorkspaceEdit();
    if (!ed.selection.isEmpty) {
      edit.replace(ed.document.uri, ed.selection, code);
    } else if (ed.document.getText().trim() === "") {
      edit.insert(ed.document.uri, new vscode.Position(0, 0), code);
    } else {
      const pick = await vscode.window.showQuickPick(["Replace File", "Append", "Cancel"], {
        placeHolder: `${ed.document.fileName.split(/[\\/]/).pop()} already has content`,
      });
      if (!pick || pick === "Cancel") return;
      if (pick === "Replace File") {
        const last = ed.document.lineAt(ed.document.lineCount - 1);
        edit.replace(ed.document.uri, new vscode.Range(0, 0, last.lineNumber, last.text.length), code);
      } else {
        const last = ed.document.lineAt(ed.document.lineCount - 1);
        edit.insert(ed.document.uri, new vscode.Position(last.lineNumber, last.text.length), `\n\n${code}`);
      }
    }
    await vscode.workspace.applyEdit(edit);
    this.post({ type: "status", text: "Applied to active editor (Ctrl+Z to undo)" });
  }

  private async handleUserPrompt(rawPrompt: string): Promise<void> {
    const trimmed = rawPrompt.trim();
    if (!trimmed) return;

    if (trimmed.startsWith("/")) {
      const [cmdRaw, ...restParts] = trimmed.split(/\s+/);
      const cmd = cmdRaw.toLowerCase();
      const rest = restParts.join(" ").trim();
      if (cmd === "/help") {
        this.post({
          type: "info",
          title: "Slash Commands",
          text: "/help · /compact · /pkg <PKG> · /tr <TR> · /remember <rule> · /memory · /forget · /atc <obj> · /dump · /debug [obj] · /test <ZCL_*> · /reload · /continue · /retry · /clear",
        });
        return;
      }
      if (cmd === "/clear") { this.orchestrator.reset(); this.post({ type: "clearFeed" }); this.postState(); return; }
      if (cmd === "/compact") { this.post({ type: "info", title: "Context Compacted", text: this.orchestrator.compact() }); this.postState(); return; }
      if (cmd === "/reload") { this.resetMcp(); this.post({ type: "info", title: "MCP Hot-Reload", text: "MCP server reset. Next SAP call will spawn the latest build." }); return; }
      if (cmd === "/pkg" && rest) { this.orchestrator.memory.setPackage(rest); this.post({ type: "info", title: "Memory", text: `Pinned package: ${rest.toUpperCase()}` }); return; }
      if (cmd === "/tr" && rest) { this.orchestrator.memory.setTransport(rest); this.post({ type: "info", title: "Memory", text: `Pinned transport: ${rest.toUpperCase()}` }); return; }
      if (cmd === "/remember" && rest) { this.orchestrator.memory.addNote(rest); this.post({ type: "info", title: "Memory", text: `Saved rule: ${rest}` }); return; }
      if (cmd === "/memory") { this.post({ type: "info", title: "Persistent Memory (~/.abapkit/memory.json)", text: JSON.stringify(this.orchestrator.memory.load(), null, 2) }); return; }
      if (cmd === "/forget") { this.orchestrator.memory.clear(); this.post({ type: "info", title: "Memory", text: "Cleared saved memory." }); return; }
      if (cmd === "/continue") { await this.handleUserPrompt("Continue from where you stopped and finish all remaining steps."); return; }
      if (cmd === "/retry" && this.lastPrompt) { await this.handleUserPrompt(this.lastPrompt); return; }
      if (cmd === "/dump") { await this.handleUserPrompt("Run AnalyzeRuntimeError and GetDumpFullDetail to inspect the latest ST22 short dump and propose a Clean Core fix."); return; }
      if (cmd === "/debug") { await this.handleUserPrompt(`Run AnalyzeRuntimeError${rest ? ` for ${rest}` : ""}, inspect breakpoints/stack, and suggest fixes.`); return; }
      if (cmd === "/atc") {
        const v = vscode.workspace.getConfiguration("abapkit").get<string>("atcDefaultVariant", "DEFAULT");
        await this.handleUserPrompt(`Run RunAtcCheck (variant '${v}') on ${rest || "the active/recent object"} and summarize findings.`);
        return;
      }
      if (cmd === "/test") {
        await this.handleUserPrompt(`Generate/update ABAP Unit tests for ${rest || "the active class"}, activate, run RunUnitTests, and fix failures.`);
        return;
      }
    }

    if (!this.sessionApiKey) {
      this.post({ type: "showKeyPanel" });
      this.post({ type: "status", text: "Add an API key to start chatting" });
      return;
    }

    if (this.busy) {
      this.orchestrator.steer(trimmed);
      this.post({ type: "userMsg", text: `↳ [Steer] ${trimmed}` });
      this.post({ type: "status", text: "Steering injected into active run" });
      return;
    }

    this.lastPrompt = trimmed;
    this.busy = true;
    this.post({ type: "userMsg", text: trimmed });
    this.post({ type: "busy", busy: true, status: "Working…" });

    const cfg = vscode.workspace.getConfiguration("abapkit");
    const mcp = await this.ensureMcp();
    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const started = Date.now();

    try {
      const answer = await this.orchestrator.ask(
        trimmed,
        {
          provider: this.provider,
          apiKey: this.sessionApiKey,
          baseUrl: this.baseUrl,
          model: this.selectedModel || defaultModelFor(this.provider),
          mode: this.mode,
          maxToolSteps: cfg.get<number>("maxToolSteps", 0),
          atcDefaultVariant: cfg.get<string>("atcDefaultVariant", "DEFAULT"),
          atcAutoCheck: cfg.get<boolean>("atcAutoCheck", true),
          cleanCoreEnabled: cfg.get<boolean>("cleanCoreEnabled", true),
          workspaceRoot: wsRoot,
          sapConfigured: Boolean(mcp),
        },
        (status) => this.post({ type: "activity", text: status }),
        (toolName, _args, summary, destructive) =>
          new Promise<UserApproval>((resolve) => {
            const id = `apr-${crypto.randomUUID()}`;
            this.pendingApprovals.set(id, resolve);
            this.post({ type: "approval", id, toolName, summary, destructive });
          }),
      );
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      this.post({
        type: "assistantMsg",
        speaker: `ABAPKIT AI · ${this.selectedModel || defaultModelFor(this.provider)} · ${secs}s`,
        text: answer,
        isError: false,
      });
    } catch (err) {
      this.post({
        type: "assistantMsg",
        speaker: "Error",
        text: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    } finally {
      this.busy = false;
      this.post({ type: "busy", busy: false, status: "Ready", tokens: this.orchestrator.estimateTokens() });
    }
  }

  private postState(): void {
    const cfg = vscode.workspace.getConfiguration("abapkit");
    this.post({
      type: "state",
      hasKey: Boolean(this.sessionApiKey),
      provider: this.provider,
      models: this.models,
      selectedModel: this.selectedModel,
      mode: this.mode,
      sapUrl: cfg.get<string>("sapUrl", ""),
      sapClient: cfg.get<string>("sapClient", "100"),
      sapSysnr: cfg.get<string>("sapSysnr", "00"),
      sapUser: cfg.get<string>("sapUser", ""),
      tlsVerify: cfg.get<boolean>("tlsVerify", true),
      tokens: this.orchestrator.estimateTokens(),
    });
  }

  private post(data: Record<string, unknown>): void {
    void this.view?.webview.postMessage(data);
  }

  private getHtml(webview: vscode.Webview, logoUri: string): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  :root { --bg:#14161A; --surf:#191B21; --elev:#21242C; --user:#182C4A; --asst:#1D1F26; --bdr:#343946; --fg:#EEF1F6; --muted:#949CAE; --accent:#3B82F6; --ok:#34D399; --warn:#FBBF24; --err:#F87171; --code:#0F1115; }
  * { box-sizing: border-box; }
  body { margin:0; padding:0; height:100vh; display:flex; flex-direction:column; background:var(--bg); color:var(--fg); font-family: var(--vscode-font-family, Segoe UI, sans-serif); font-size:12.5px; }
  .bar { display:flex; align-items:center; gap:6px; padding:8px 10px; background:var(--surf); border-bottom:1px solid var(--bdr); }
  .brand { display:flex; align-items:center; gap:6px; font-weight:700; flex:1; }
  .brand img { width:18px; height:18px; border-radius:4px; }
  .dot { width:7px; height:7px; border-radius:50%; background:var(--warn); display:inline-block; }
  .dot.ok { background:var(--ok); }
  button.pill { background:var(--elev); color:var(--fg); border:1px solid var(--bdr); border-radius:7px; padding:3px 9px; font-size:11px; font-weight:600; cursor:pointer; }
  button.pill:hover { background:#303440; border-color:var(--accent); }
  button.pill.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button.pill.primary:hover { background:#2563EB; }
  .drawer { display:none; padding:10px; background:var(--surf); border-bottom:1px solid var(--bdr); }
  .drawer.open { display:block; }
  .drawer input[type=text], .drawer input[type=password] { width:100%; background:var(--bg); color:var(--fg); border:1px solid var(--bdr); border-radius:6px; padding:5px 8px; margin:3px 0 6px; font-size:12px; }
  .feed { flex:1; overflow-y:auto; padding:12px; display:flex; flex-direction:column; gap:10px; }
  .card { border:1px solid var(--bdr); border-radius:10px; padding:9px 12px; }
  .card.user { background:var(--user); border-left:3px solid var(--accent); margin-left:24px; }
  .card.asst { background:var(--asst); border-left:3px solid var(--ok); }
  .card.err { background:#401A1E; border-left:3px solid var(--err); }
  .card.apr { background:#3A2E16; border-left:3px solid var(--warn); }
  .card.info { background:var(--elev); border-left:3px solid var(--accent); }
  .hdr { display:flex; align-items:center; gap:5px; font-size:11px; font-weight:700; margin-bottom:5px; }
  .hdr span { flex:1; color:var(--ok); }
  .card.user .hdr span { color:var(--accent); }
  .card.err .hdr span { color:var(--err); }
  .card.apr .hdr span { color:var(--warn); }
  .thought { background:var(--elev); border:1px solid var(--bdr); border-radius:8px; padding:5px 9px; font-size:11px; color:var(--muted); }
  .thought summary { cursor:pointer; font-weight:600; }
  pre { background:var(--code); border:1px solid var(--bdr); border-radius:7px; padding:8px; overflow-x:auto; font-family:Consolas,monospace; font-size:11.5px; margin:6px 0; }
  .codehdr { display:flex; align-items:center; gap:5px; background:#191C23; border:1px solid var(--bdr); border-bottom:none; border-radius:7px 7px 0 0; padding:4px 8px; font-size:10.5px; color:var(--muted); margin-top:6px; }
  .codehdr + pre { border-radius:0 0 7px 7px; margin-top:0; }
  .codehdr span { flex:1; }
  .composer { padding:8px 10px 10px; border-top:1px solid var(--bdr); background:var(--bg); }
  .statusrow { display:flex; justify-content:space-between; font-size:11px; color:var(--muted); margin-bottom:5px; }
  .box { background:var(--surf); border:1px solid var(--bdr); border-radius:11px; padding:8px; }
  .box:focus-within { border-color:var(--accent); }
  textarea { width:100%; height:52px; resize:none; background:transparent; border:none; outline:none; color:var(--fg); font-family:inherit; font-size:12.5px; }
  .row { display:flex; align-items:center; gap:4px; margin-top:6px; }
  select { background:var(--elev); color:var(--fg); border:1px solid var(--bdr); border-radius:6px; padding:3px 5px; font-size:11px; }
  select#modelSel { flex:1; min-width:80px; }
  .welcome { text-align:center; padding:24px 12px; color:var(--muted); }
  .welcome img { width:44px; height:44px; margin-bottom:8px; }
  .welcome h2 { color:var(--fg); margin:4px 0; font-size:16px; }
  .starter { display:flex; justify-content:space-between; background:var(--elev); border:1px solid var(--bdr); border-radius:9px; padding:8px 12px; margin-top:7px; cursor:pointer; text-align:left; font-size:11.5px; color:var(--fg); }
  .starter:hover { border-color:var(--accent); background:#2C303C; }
</style>
</head>
<body>
  <div class="bar">
    <div class="brand"><img src="${logoUri}" alt="ABAPKIT" /><span>ABAPKIT AI</span><span id="keyDot" class="dot"></span></div>
    <button class="pill" id="keyBtn">Key</button>
    <button class="pill" id="sapBtn">SAP</button>
    <button class="pill" id="newBtn">+ New</button>
  </div>
  <div class="drawer" id="keyDrawer">
    <input id="keyInput" type="password" placeholder="Paste sk-ant-..., AIza..., sk-or-..., gsk_..., or sk-..." />
    <label style="font-size:11px;color:var(--muted);"><input id="saveDef" type="checkbox" checked /> Save in VS Code SecretStorage</label>
    <div class="row"><button class="pill primary" id="saveKeyBtn">Apply & Detect</button><button class="pill" id="clearKeyBtn">Clear Saved</button></div>
  </div>
  <div class="drawer" id="sapDrawer">
    <input id="sapUrl" type="text" placeholder="SAP URL (https://host:44300)" />
    <div class="row"><input id="sapClient" type="text" placeholder="Client" style="width:65px" /><input id="sapSysnr" type="text" placeholder="SysNr" style="width:55px" /><input id="sapUser" type="text" placeholder="User" /></div>
    <input id="sapPass" type="password" placeholder="SAP Password (saved in SecretStorage)" />
    <label style="font-size:11px;color:var(--muted);"><input id="tlsVerify" type="checkbox" checked /> Verify SAP TLS certificates</label>
    <div class="row"><button class="pill primary" id="saveSapBtn">Save SAP</button></div>
  </div>
  <div class="feed" id="feed"></div>
  <div class="composer">
    <div class="statusrow"><span id="statusTxt">● Ready · /help</span><span id="tokBadge">~0 tok</span></div>
    <div id="chips" style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:5px;"></div>
    <div class="box">
      <textarea id="prompt" placeholder="Ask ABAPKIT AI… (Enter sends or steers live · Shift+Enter newline · /help)"></textarea>
      <div class="row">
        <select id="modeSel"><option>Ask</option><option selected>Edit</option><option>Agent</option></select>
        <button class="pill" id="edBtn">+ Ed</button>
        <select id="modelSel"><option>Add API key</option></select>
        <button class="pill" id="refBtn">↻</button>
        <button class="pill" id="stopBtn" style="display:none">Stop</button>
        <button class="pill primary" id="sendBtn">Send</button>
      </div>
    </div>
  </div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const feed = document.getElementById('feed');
const promptEl = document.getElementById('prompt');
const statusTxt = document.getElementById('statusTxt');
const tokBadge = document.getElementById('tokBadge');
const stopBtn = document.getElementById('stopBtn');
const modelSel = document.getElementById('modelSel');
const keyDot = document.getElementById('keyDot');
const chipsEl = document.getElementById('chips');
let attached = [];
let activeThought = null;
let thoughtCount = 0;

function showWelcome() {
  feed.innerHTML = '';
  const w = document.createElement('div');
  w.className = 'welcome';
  w.innerHTML = '<img src="${logoUri}" alt="ABAPKIT" /><h2>ABAPKIT AI</h2><div style="font-size:11.5px;margin-bottom:10px">Clean Core ABAP, CDS, RAP & ADT assistant.<br/>Type /help for commands.</div>';
  ['Search Z* objects in SAP', '/whereused ZCL_DEMO', '/dump Inspect latest ST22 short dump', '/verify Check my last change'].forEach(t => {
    const s = document.createElement('div');
    s.className = 'starter';
    s.innerHTML = '<span>' + esc(t) + '</span><span>→</span>';
    s.onclick = () => send(t);
    w.appendChild(s);
  });
  feed.appendChild(w);
}
function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function clearWelcome() { const w = feed.querySelector('.welcome'); if (w) w.remove(); }
function renderMarkdown(container, md) {
  const parts = String(md).split(/(\`\`\`[a-zA-Z0-9_+-]*\\r?\\n[\\s\\S]*?\`\`\`)/g);
  for (const part of parts) {
    const m = part.match(/^\`\`\`([a-zA-Z0-9_+-]*)\\r?\\n([\\s\\S]*?)\`\`\`$/);
    if (m) {
      const lang = (m[1] || 'CODE').toUpperCase();
      const code = m[2].replace(/\\r?\\n$/, '');
      const hdr = document.createElement('div'); hdr.className = 'codehdr';
      hdr.innerHTML = '<span>' + esc(lang) + '</span>';
      const apply = document.createElement('button'); apply.className = 'pill'; apply.textContent = 'Apply';
      apply.onclick = () => vscode.postMessage({ type: 'applyCode', code });
      const copy = document.createElement('button'); copy.className = 'pill'; copy.textContent = 'Copy';
      copy.onclick = () => { navigator.clipboard.writeText(code); copy.textContent = 'Copied'; };
      hdr.appendChild(apply); hdr.appendChild(copy);
      const pre = document.createElement('pre'); pre.textContent = code;
      container.appendChild(hdr); container.appendChild(pre);
    } else if (part.trim()) {
      const div = document.createElement('div');
      div.style.whiteSpace = 'pre-wrap';
      div.innerHTML = esc(part).replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>').replace(/\`([^\`]+)\`/g, '<code style="background:var(--code);padding:1px 4px;border-radius:4px">$1</code>');
      container.appendChild(div);
    }
  }
}
function send(override) {
  const raw = (override !== undefined ? override : promptEl.value).trim();
  if (!raw && !attached.length) return;
  let full = raw;
  if (attached.length) {
    full = 'Attached context:\\n' + attached.map(a => '\\n--- ' + a.label + ' ---\\n' + a.content).join('\\n') + '\\n\\nUser request:\\n' + raw;
    attached = []; chipsEl.innerHTML = '';
  }
  if (override === undefined) promptEl.value = '';
  vscode.postMessage({ type: 'send', text: full });
}
function addThought(text) {
  clearWelcome();
  if (!activeThought) {
    thoughtCount = 0;
    activeThought = document.createElement('details');
    activeThought.className = 'thought';
    activeThought.open = true;
    activeThought.innerHTML = '<summary>Working…</summary>';
    feed.appendChild(activeThought);
  }
  thoughtCount++;
  activeThought.querySelector('summary').textContent = 'Working… (' + thoughtCount + ' steps)';
  const ln = document.createElement('div'); ln.textContent = '• ' + text;
  activeThought.appendChild(ln);
  feed.scrollTop = feed.scrollHeight;
}
function closeThought(label) {
  if (!activeThought) return;
  activeThought.open = false;
  activeThought.querySelector('summary').textContent = label + ' (' + thoughtCount + ' steps)';
  activeThought = null;
}
document.getElementById('keyBtn').onclick = () => document.getElementById('keyDrawer').classList.toggle('open');
document.getElementById('sapBtn').onclick = () => document.getElementById('sapDrawer').classList.toggle('open');
document.getElementById('newBtn').onclick = () => vscode.postMessage({ type: 'newChat' });
document.getElementById('sendBtn').onclick = () => send();
document.getElementById('stopBtn').onclick = () => vscode.postMessage({ type: 'stop' });
document.getElementById('edBtn').onclick = () => vscode.postMessage({ type: 'attachEditor' });
document.getElementById('refBtn').onclick = () => vscode.postMessage({ type: 'refreshModels' });
document.getElementById('modeSel').onchange = (e) => vscode.postMessage({ type: 'setMode', mode: e.target.value });
modelSel.onchange = (e) => vscode.postMessage({ type: 'setModel', model: e.target.value });
document.getElementById('saveKeyBtn').onclick = () => {
  vscode.postMessage({ type: 'saveKey', key: document.getElementById('keyInput').value, saveDefault: document.getElementById('saveDef').checked });
  document.getElementById('keyInput').value = '';
  document.getElementById('keyDrawer').classList.remove('open');
};
document.getElementById('clearKeyBtn').onclick = () => vscode.postMessage({ type: 'clearKey' });
document.getElementById('saveSapBtn').onclick = () => {
  vscode.postMessage({
    type: 'saveSap',
    url: document.getElementById('sapUrl').value,
    client: document.getElementById('sapClient').value,
    sysnr: document.getElementById('sapSysnr').value,
    user: document.getElementById('sapUser').value,
    password: document.getElementById('sapPass').value,
    tlsVerify: document.getElementById('tlsVerify').checked,
  });
  document.getElementById('sapPass').value = '';
  document.getElementById('sapDrawer').classList.remove('open');
};
promptEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});
window.addEventListener('message', ({ data: m }) => {
  if (m.type === 'state') {
    keyDot.classList.toggle('ok', m.hasKey);
    document.getElementById('sapUrl').value = m.sapUrl || '';
    document.getElementById('sapClient').value = m.sapClient || '100';
    document.getElementById('sapSysnr').value = m.sapSysnr || '00';
    document.getElementById('sapUser').value = m.sapUser || '';
    document.getElementById('tlsVerify').checked = m.tlsVerify !== false;
    modelSel.innerHTML = '';
    if (!m.hasKey || !m.models.length) {
      modelSel.innerHTML = '<option>' + (m.hasKey ? 'Click ↻ to load' : 'Add API key') + '</option>';
    } else {
      for (const md of m.models) {
        const opt = document.createElement('option'); opt.value = md.id; opt.textContent = md.id + ' · ' + md.tier;
        if (md.id === m.selectedModel) opt.selected = true;
        modelSel.appendChild(opt);
      }
    }
    tokBadge.textContent = '~' + (m.tokens || 0) + ' tok';
  } else if (m.type === 'showKeyPanel') {
    document.getElementById('keyDrawer').classList.add('open');
  } else if (m.type === 'clearFeed') {
    showWelcome();
  } else if (m.type === 'status') {
    statusTxt.textContent = '● ' + m.text;
  } else if (m.type === 'busy') {
    stopBtn.style.display = m.busy ? 'inline-block' : 'none';
    const sb = document.getElementById('sendBtn');
    if (sb) {
      sb.textContent = m.busy ? 'Steer…' : 'Send';
      sb.title = m.busy ? 'Running — type to steer live, or click Stop' : 'Send prompt (Enter)';
      sb.style.opacity = m.busy ? '0.82' : '1';
    }
    if (window.__akTimer) { clearInterval(window.__akTimer); window.__akTimer = null; }
    if (m.busy) {
      const start = Date.now();
      const base = m.status || 'Working…';
      statusTxt.textContent = '● ' + base + ' (0s)';
      window.__akTimer = setInterval(() => {
        const s = Math.floor((Date.now() - start) / 1000);
        statusTxt.textContent = '● ' + base + ' (' + s + 's)';
      }, 1000);
    } else {
      statusTxt.textContent = '● ' + m.status;
    }
    if (typeof m.tokens === 'number') tokBadge.textContent = '~' + m.tokens + ' tok';
  } else if (m.type === 'activity') {
    addThought(m.text);
  } else if (m.type === 'attached') {
    attached.push({ label: m.label, content: m.content });
    const c = document.createElement('button'); c.className = 'pill'; c.textContent = m.label + ' ×';
    c.onclick = () => { attached = attached.filter(x => x.label !== m.label); c.remove(); };
    chipsEl.appendChild(c);
  } else if (m.type === 'userMsg') {
    clearWelcome();
    const d = document.createElement('div'); d.className = 'card user';
    d.innerHTML = '<div class="hdr"><span>You</span></div>';
    const b = document.createElement('div'); b.style.whiteSpace = 'pre-wrap'; b.textContent = m.text;
    d.appendChild(b); feed.appendChild(d); feed.scrollTop = feed.scrollHeight;
  } else if (m.type === 'info') {
    clearWelcome();
    const d = document.createElement('div'); d.className = 'card info';
    d.innerHTML = '<div class="hdr"><span>' + esc(m.title) + '</span></div>';
    renderMarkdown(d, m.text); feed.appendChild(d); feed.scrollTop = feed.scrollHeight;
  } else if (m.type === 'assistantMsg') {
    closeThought(m.isError ? 'Thought process (failed)' : 'Thought process');
    const d = document.createElement('div'); d.className = 'card ' + (m.isError ? 'err' : 'asst');
    const hdr = document.createElement('div'); hdr.className = 'hdr';
    hdr.innerHTML = '<span>' + (m.isError ? '✗ ' : '◆ ') + esc(m.speaker) + '</span>';
    if (m.isError) {
      const cont = document.createElement('button'); cont.className = 'pill primary'; cont.textContent = 'Continue';
      cont.onclick = () => vscode.postMessage({ type: 'continue' });
      const ret = document.createElement('button'); ret.className = 'pill'; ret.textContent = 'Retry';
      ret.onclick = () => vscode.postMessage({ type: 'retry' });
      hdr.appendChild(cont); hdr.appendChild(ret);
    }
    const copy = document.createElement('button'); copy.className = 'pill'; copy.textContent = 'Copy';
    copy.onclick = () => navigator.clipboard.writeText(m.text);
    hdr.appendChild(copy); d.appendChild(hdr);
    renderMarkdown(d, m.text); feed.appendChild(d); feed.scrollTop = feed.scrollHeight;
  } else if (m.type === 'approval') {
    const d = document.createElement('div'); d.className = 'card apr';
    d.innerHTML = '<div class="hdr"><span>' + (m.destructive ? '⚠ DESTRUCTIVE: ' : 'Permission Required: ') + esc(m.toolName) + '</span></div>';
    const pre = document.createElement('pre'); pre.textContent = m.summary; d.appendChild(pre);
    const row = document.createElement('div'); row.className = 'row';
    const done = (lbl) => { row.innerHTML = '<span style="font-size:11px;color:var(--muted)">' + lbl + '</span>'; };
    const a1 = document.createElement('button'); a1.className = 'pill primary'; a1.textContent = 'Allow Once';
    a1.onclick = () => { done('✓ Allowed once'); vscode.postMessage({ type: 'approvalResponse', id: m.id, choice: 'ALLOW_ONCE' }); };
    row.appendChild(a1);
    if (!m.destructive) {
      const a2 = document.createElement('button'); a2.className = 'pill'; a2.textContent = 'Allow Session';
      a2.onclick = () => { done('✓ Allowed for session'); vscode.postMessage({ type: 'approvalResponse', id: m.id, choice: 'ALLOW_SESSION' }); };
      row.appendChild(a2);
    }
    const deny = document.createElement('button'); deny.className = 'pill'; deny.textContent = 'Deny';
    deny.onclick = () => { done('✗ Denied'); vscode.postMessage({ type: 'approvalResponse', id: m.id, choice: 'DENY' }); };
    row.appendChild(deny); d.appendChild(row); feed.appendChild(d); feed.scrollTop = feed.scrollHeight;
  }
});
showWelcome();
</script>
</body>
</html>`;
  }
}
