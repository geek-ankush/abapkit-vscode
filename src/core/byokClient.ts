import type { McpTool } from "./mcpClient";

export type LlmProvider = "ANTHROPIC" | "OPENAI_COMPATIBLE" | "GEMINI";

export interface DetectedProvider {
  provider: LlmProvider;
  baseUrl: string;
  label: string;
}

export interface ModelInfo {
  id: string;
  tier: "FAST" | "BALANCED" | "REASONING";
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  thoughtSignature?: string;
}

export interface LlmMessage {
  role: "user" | "assistant" | "tool";
  text: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
}

const NON_CHAT_TOKENS = [
  "tts", "-image", "image-gen", "imagen", "audio", "veo", "lyria",
  "live", "embed", "whisper", "moderation", "realtime", "antigravity",
];

export function isNonChatModel(id: string): boolean {
  const lower = id.toLowerCase();
  return NON_CHAT_TOKENS.some((tok) => lower.includes(tok));
}

export function classifyTier(id: string): "FAST" | "BALANCED" | "REASONING" {
  const lower = id.toLowerCase();
  if (lower.includes("haiku") || lower.includes("flash-lite") || /(^|[-_./])(mini|nano|instant)($|[-_./])/.test(lower)) {
    return "FAST";
  }
  if (lower.includes("opus") || /(^|[-_./])(o3|o1|reasoner|pro)($|[-_./])/.test(lower)) {
    return "REASONING";
  }
  return "BALANCED";
}

export function detectProviderFromKey(apiKey: string): DetectedProvider | null {
  const k = apiKey.trim();
  if (!k) return null;
  if (k.startsWith("sk-ant-")) return { provider: "ANTHROPIC", baseUrl: "https://api.anthropic.com", label: "Anthropic Claude" };
  if (k.startsWith("AIza")) return { provider: "GEMINI", baseUrl: "https://generativelanguage.googleapis.com", label: "Google Gemini" };
  if (k.startsWith("sk-or-")) return { provider: "OPENAI_COMPATIBLE", baseUrl: "https://openrouter.ai/api/v1", label: "OpenRouter" };
  if (k.startsWith("gsk_")) return { provider: "OPENAI_COMPATIBLE", baseUrl: "https://api.groq.com/openai/v1", label: "Groq" };
  if (k.startsWith("sk-")) return { provider: "OPENAI_COMPATIBLE", baseUrl: "https://api.openai.com/v1", label: "OpenAI" };
  return null;
}

export function defaultModelFor(provider: LlmProvider): string {
  switch (provider) {
    case "ANTHROPIC": return "claude-sonnet-4-20250514";
    case "GEMINI": return "gemini-2.5-flash";
    case "OPENAI_COMPATIBLE": return "gpt-4o-mini";
  }
}

export function sanitizeGeminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeGeminiSchema);
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (["additionalProperties", "$schema", "default", "pattern", "examples"].includes(k)) continue;
      out[k] = sanitizeGeminiSchema(v);
    }
    return out;
  }
  return node;
}

export class ByokLlmClient {
  private controller: AbortController | null = null;

  cancel(): void {
    this.controller?.abort();
    this.controller = null;
  }

  async discoverModels(provider: LlmProvider, apiKey: string, baseUrl: string): Promise<ModelInfo[]> {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    let ids: string[] = [];
    if (provider === "GEMINI") {
      const r = await fetch(`${cleanBase}/v1beta/models`, {
        headers: { "x-goog-api-key": apiKey.trim() },
      });
      if (!r.ok) throw new Error(`Gemini model discovery failed (HTTP ${r.status}): ${await r.text()}`);
      const data = (await r.json()) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> };
      ids = (data.models ?? [])
        .filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
        .map((m) => String(m.name ?? "").replace(/^models\//, ""))
        .filter((id) => id && !isNonChatModel(id));
    } else if (provider === "ANTHROPIC") {
      const r = await fetch(`${cleanBase}/v1/models`, {
        headers: { "x-api-key": apiKey.trim(), "anthropic-version": "2023-06-01" },
      });
      if (!r.ok) throw new Error(`Anthropic model discovery failed (HTTP ${r.status}): ${await r.text()}`);
      const data = (await r.json()) as { data?: Array<{ id?: string }> };
      ids = (data.data ?? []).map((m) => String(m.id ?? "")).filter((id) => id && !isNonChatModel(id));
    } else {
      const r = await fetch(`${cleanBase}/models`, {
        headers: apiKey.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : {},
      });
      if (!r.ok) throw new Error(`OpenAI model discovery failed (HTTP ${r.status}): ${await r.text()}`);
      const data = (await r.json()) as { data?: Array<{ id?: string }> };
      ids = (data.data ?? []).map((m) => String(m.id ?? "")).filter((id) => id && !isNonChatModel(id));
    }
    return ids.map((id) => ({ id, tier: classifyTier(id) }));
  }

  async send(params: {
    provider: LlmProvider;
    apiKey: string;
    baseUrl: string;
    model: string;
    systemPrompt: string;
    history: LlmMessage[];
    tools: McpTool[];
    timeoutMs?: number;
  }): Promise<LlmMessage> {
    this.controller = new AbortController();
    const timer = setTimeout(() => this.controller?.abort(), params.timeoutMs ?? 45_000);
    try {
      const base = params.baseUrl.replace(/\/+$/, "");
      if (params.provider === "ANTHROPIC") return await this.callAnthropic(base, params);
      if (params.provider === "GEMINI") return await this.callGemini(base, params);
      return await this.callOpenAi(base, params);
    } finally {
      clearTimeout(timer);
      this.controller = null;
    }
  }

  private async callAnthropic(base: string, p: { apiKey: string; model: string; systemPrompt: string; history: LlmMessage[]; tools: McpTool[] }): Promise<LlmMessage> {
    const messages = p.history.map((m) => {
      if (m.role === "user") return { role: "user", content: m.text };
      if (m.role === "tool") return { role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: m.text }] };
      const blocks: unknown[] = [];
      if (m.text) blocks.push({ type: "text", text: m.text });
      for (const tc of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
      return { role: "assistant", content: blocks };
    });
    const body: Record<string, unknown> = { model: p.model, max_tokens: 4096, system: p.systemPrompt, messages };
    if (p.tools.length) {
      body.tools = p.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
    }
    const r = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": p.apiKey.trim(), "anthropic-version": "2023-06-01" },
      body: JSON.stringify(body),
      signal: this.controller?.signal,
    });
    if (!r.ok) throw new Error(`Anthropic API HTTP ${r.status}: ${await r.text()}`);
    const data = (await r.json()) as { content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }> };
    const text = (data.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
    const toolCalls: ToolCall[] = (data.content ?? [])
      .filter((b) => b.type === "tool_use")
      .map((b) => ({ id: String(b.id ?? ""), name: String(b.name ?? ""), arguments: b.input ?? {} }));
    return { role: "assistant", text, toolCalls };
  }

  private async callOpenAi(base: string, p: { apiKey: string; model: string; systemPrompt: string; history: LlmMessage[]; tools: McpTool[] }): Promise<LlmMessage> {
    const messages: unknown[] = [{ role: "system", content: p.systemPrompt }];
    for (const m of p.history) {
      if (m.role === "user") messages.push({ role: "user", content: m.text });
      else if (m.role === "tool") messages.push({ role: "tool", tool_call_id: m.toolCallId, content: m.text });
      else {
        const am: Record<string, unknown> = { role: "assistant", content: m.text };
        if (m.toolCalls?.length) {
          am.tool_calls = m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          }));
        }
        messages.push(am);
      }
    }
    const body: Record<string, unknown> = { model: p.model, messages };
    if (p.tools.length) {
      body.tools = p.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (p.apiKey.trim()) headers.Authorization = `Bearer ${p.apiKey.trim()}`;
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: this.controller?.signal,
    });
    if (!r.ok) throw new Error(`OpenAI API HTTP ${r.status}: ${await r.text()}`);
    const data = (await r.json()) as {
      choices?: Array<{ message?: { content?: string; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>;
    };
    const msg = data.choices?.[0]?.message;
    const toolCalls: ToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({
      id: String(tc.id ?? ""),
      name: String(tc.function?.name ?? ""),
      arguments: tc.function?.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {},
    }));
    return { role: "assistant", text: msg?.content ?? "", toolCalls };
  }

  private async callGemini(base: string, p: { apiKey: string; model: string; systemPrompt: string; history: LlmMessage[]; tools: McpTool[] }): Promise<LlmMessage> {
    const contents = p.history.map((m) => {
      if (m.role === "user") return { role: "user", parts: [{ text: m.text }] };
      if (m.role === "tool") return { role: "user", parts: [{ functionResponse: { name: m.toolName, response: { result: m.text } } }] };
      const parts: unknown[] = [];
      if (m.text) parts.push({ text: m.text });
      for (const tc of m.toolCalls ?? []) {
        parts.push({
          functionCall: { name: tc.name, args: tc.arguments },
          thoughtSignature: tc.thoughtSignature || "skip_thought_signature_validator",
        });
      }
      return { role: "model", parts };
    });
    const body: Record<string, unknown> = {
      system_instruction: { parts: [{ text: p.systemPrompt }] },
      contents,
    };
    if (p.tools.length) {
      body.tools = [{ functionDeclarations: p.tools.map((t) => ({ name: t.name, description: t.description, parameters: sanitizeGeminiSchema(t.inputSchema) })) }];
    }
    const r = await fetch(`${base}/v1beta/models/${encodeURIComponent(p.model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": p.apiKey.trim() },
      body: JSON.stringify(body),
      signal: this.controller?.signal,
    });
    if (!r.ok) throw new Error(`Gemini API HTTP ${r.status}: ${await r.text()}`);
    const data = (await r.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; functionCall?: { name?: string; args?: Record<string, unknown> }; thoughtSignature?: string }> } }>;
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = parts.filter((pt) => pt.text).map((pt) => pt.text ?? "").join("\n");
    const toolCalls: ToolCall[] = parts
      .filter((pt) => pt.functionCall)
      .map((pt, i) => ({
        id: `gemini_call_${i + 1}`,
        name: String(pt.functionCall?.name ?? ""),
        arguments: pt.functionCall?.args ?? {},
        thoughtSignature: pt.thoughtSignature,
      }));
    return { role: "assistant", text, toolCalls };
  }
}
