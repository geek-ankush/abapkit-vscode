import { ByokLlmClient, type LlmMessage, type LlmProvider } from "./byokClient";
import type { McpStdioClient, McpTool } from "./mcpClient";
import { loadProjectRules, MemoryStore } from "./memoryStore";
import { PermissionPolicy, unwrapToolCall, type ChatMode, type UserApproval } from "./permissionPolicy";

export interface OrchestratorOptions {
  provider: LlmProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
  mode: ChatMode;
  maxToolSteps: number; // 0 = unlimited
  atcDefaultVariant: string;
  atcAutoCheck: boolean;
  cleanCoreEnabled: boolean;
  workspaceRoot?: string;
  sapConfigured: boolean;
}

export type ApprovalCallback = (toolName: string, args: Record<string, unknown>, summary: string, destructive: boolean) => Promise<UserApproval>;

export class AgentOrchestrator {
  readonly history: LlmMessage[] = [];
  readonly policy = new PermissionPolicy();
  readonly memory = new MemoryStore();
  private readonly steerQueue: string[] = [];
  private cachedTools: McpTool[] | null = null;
  private cancelled = false;
  private sessionConfirmedPackage = "";

  constructor(private readonly llm: ByokLlmClient, private readonly mcp: McpStdioClient | null) {}

  steer(note: string): void {
    if (note.trim()) this.steerQueue.push(note.trim());
  }

  cancel(): void {
    this.cancelled = true;
    this.llm.cancel();
  }

  reset(): void {
    this.history.length = 0;
    this.policy.resetSession();
    this.sessionConfirmedPackage = "";
    this.cachedTools = null;
  }

  estimateTokens(): number {
    const chars = this.history.reduce((acc, m) => acc + (m.text?.length ?? 0), 0);
    return Math.ceil(chars / 4);
  }

  compact(keepRecent = 6): string {
    const before = this.history.length;
    if (before <= keepRecent + 1) return `Context already compact (${before} msgs).`;
    const split = Math.max(0, before - keepRecent);
    const lines = this.history.slice(0, split).map((m) => `- ${m.role}: ${(m.text || "").replace(/\s+/g, " ").slice(0, 140)}`);
    const kept = this.history.slice(split);
    this.history.length = 0;
    this.history.push({ role: "user", text: `[Compacted ${split} earlier messages]\n${lines.join("\n")}` }, ...kept);
    return `Compacted ${before} → ${this.history.length} messages (~${this.estimateTokens()} tok).`;
  }

  private buildSystemPrompt(opts: OrchestratorOptions): string {
    const lines = [
      "You are ABAPKIT AI, an expert SAP ABAP, CDS, RAP, and ADT assistant running inside VS Code.",
      "ACT BY DEFAULT: When connected to SAP in Edit or Agent mode, treat ANY request to build, create, write, implement, refactor, or fix ABAP/CDS/RAP/Fiori artifacts (even phrased casually like 'write the code for...', 'give me a report', or 'build an app') as an instruction to ACTUALLY CREATE/EDIT them directly in SAP using your ADT tools. Only stay read-only if the user explicitly asks to 'only show', 'just explain', or 'do not create/modify'.",
      "STRICT SYNTAX-FIRST LIFECYCLE (do NOT dump everything at once or loop forever):\n"
        + "1. Plan briefly: list exact object names, types, dependency order, and target package.\n"
        + "2. Build ONE object at a time in dependency order: create/update -> IMMEDIATELY call CheckSyntax -> fix ONLY if CheckSyntax reports errors (max 2 fix attempts per object). Only move to the next dependent object once the current one is clean.\n"
        + "3. Batch-activate dependent objects together at the end via ActivateObjects([uri1, uri2, ...]), then verify once.\n"
        + "4. STOP LOOPING: If the same object or tool fails twice in a row (e.g. HTTP 415/403/syntax loop), stop retrying it, state the exact error in one line, and continue with independent objects or ask the user.\n"
        + "5. Be concise: NEVER re-print full source code in chat that was already written to SAP. Give a short status table of created/activated/failed objects.",
      "Never claim an object was created or activated unless the tool returned success without error.",
    ];
    if (opts.cleanCoreEnabled) {
      lines.push(
        "Clean Core Guidelines: Prefer SAP-released CDS views & BOs (I_SalesOrderTP, I_SalesOrder, I_Product, I_Customer, api.sap.com). " +
          "Avoid direct SELECT hits on classic tables (VBAK, VBAP, MARA, MARD, BKPF, BSEG); create a wrapper ZI_* CDS view instead. " +
          `Use RunAtcCheck with variant '${opts.atcDefaultVariant || "DEFAULT"}'.`,
      );
    }
    const mem = this.memory.load();
    if (mem.preferredPackage) lines.push(`Pinned target package: ${mem.preferredPackage} (always use this package).`);
    if (mem.preferredTransport) lines.push(`Pinned transport: ${mem.preferredTransport}.`);
    for (const n of mem.notes) lines.push(`Rule: ${n}`);
    const rules = loadProjectRules(opts.workspaceRoot);
    if (rules) lines.push(rules);
    return lines.join("\n\n");
  }

  async ask(
    prompt: string,
    opts: OrchestratorOptions,
    onStatus: (msg: string) => void,
    onApproval: ApprovalCallback,
  ): Promise<string> {
    this.cancelled = false;
    this.history.push({ role: "user", text: prompt });

    let tools: McpTool[] = [];
    if (opts.sapConfigured && this.mcp) {
      if (!this.cachedTools) {
        onStatus("Loading ABAPKIT MCP tools…");
        this.cachedTools = await this.mcp.listTools();
      }
      tools = opts.mode === "Ask"
        ? this.cachedTools.filter((t) => !t.name.startsWith("Create") && !t.name.startsWith("Modify") && !t.name.startsWith("Delete") && !t.name.startsWith("Activate"))
        : this.cachedTools;
    }

    const maxSteps = opts.maxToolSteps > 0 ? opts.maxToolSteps : Number.MAX_SAFE_INTEGER;
    const systemPrompt = this.buildSystemPrompt(opts);
    const failCounts = new Map<string, number>();

    for (let step = 1; step <= maxSteps; step++) {
      if (this.cancelled) return "(Cancelled by user)";
      if (this.estimateTokens() > 24_000) {
        onStatus(this.compact(6));
      }
      while (this.steerQueue.length > 0) {
        const note = this.steerQueue.shift()!;
        onStatus(`↳ Steer: ${note}`);
        this.history.push({ role: "user", text: `USER STEERING (follow immediately): ${note}` });
      }
      const stepLabel = maxSteps === Number.MAX_SAFE_INTEGER ? `step ${step}` : `step ${step}/${maxSteps}`;
      onStatus(`Thinking (${opts.model}, ${stepLabel})…`);

      const reply = await this.llm.send({
        provider: opts.provider,
        apiKey: opts.apiKey,
        baseUrl: opts.baseUrl,
        model: opts.model,
        systemPrompt,
        history: this.history,
        tools,
      });
      this.history.push(reply);

      if (!reply.toolCalls?.length) {
        return reply.text || "";
      }

      for (const tc of reply.toolCalls) {
        if (this.cancelled) return "(Cancelled by user)";
        const resolved = unwrapToolCall(tc.name, tc.arguments);
        onStatus(`Calling tool: ${resolved.toolName}…`);
        const decision = this.policy.evaluate(opts.mode, resolved.toolName, resolved.args);
        let output = "";

        if (decision === "DENY") {
          output = `BLOCKED: '${resolved.toolName}' is disabled in Ask (read-only) mode.`;
          onStatus(`Blocked (Ask mode): ${resolved.toolName}`);
        } else if (decision === "ASK_USER") {
          const expectedPkg = this.memory.load().preferredPackage || this.sessionConfirmedPackage;
          const summary = this.policy.formatSummary(resolved.toolName, resolved.args, expectedPkg);
          const destructive = resolved.toolName === "DeleteObject" || resolved.toolName === "DeleteServiceBinding";
          const choice = await onApproval(resolved.toolName, resolved.args, summary, destructive);
          if (choice === "DENY") {
            output = `DENIED BY USER: '${resolved.toolName}' was declined.`;
            onStatus(`Denied: ${resolved.toolName}`);
          } else {
            if (choice === "ALLOW_SESSION" && !destructive) this.policy.allowForSession(resolved.toolName);
            if (!this.sessionConfirmedPackage && typeof resolved.args.package === "string" && resolved.args.package.trim()) {
              this.sessionConfirmedPackage = resolved.args.package.trim().toUpperCase();
            }
            onStatus(`Approved: ${resolved.toolName}`);
            output = this.mcp ? await this.mcp.callTool(tc.name, tc.arguments) : "ERROR: SAP MCP not configured.";
          }
        } else {
          output = this.mcp ? await this.mcp.callTool(tc.name, tc.arguments) : "ERROR: SAP MCP not configured.";
        }
        const key = `${resolved.toolName}:${String(resolved.args.name ?? resolved.args.class_name ?? resolved.args.cds_name ?? resolved.args.object_uri ?? "")}`;
        const isErr = /^(error|http\s+\d{3}|blocked|denied|failed)/i.test(output.trim());
        if (isErr) {
          const n = (failCounts.get(key) ?? 0) + 1;
          failCounts.set(key, n);
          if (n >= 2) {
            output += `\n[LOOP GUARD: '${key}' has failed ${n} times. STOP retrying this exact object/tool; report the error concisely and move on or ask the user.]`;
          }
        } else {
          failCounts.delete(key);
        }
        const trimmedOutput = output.length > 3500
          ? `${output.slice(0, 3500)}\n... [truncated ${output.length - 3500} chars to save tokens]`
          : output;
        this.history.push({ role: "tool", text: trimmedOutput, toolCallId: tc.id, toolName: tc.name });
      }
    }
    return `(Stopped after reaching max tool steps: ${opts.maxToolSteps})`;
  }
}
