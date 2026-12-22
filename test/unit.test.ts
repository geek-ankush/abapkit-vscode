import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { classifyTier, detectProviderFromKey, isNonChatModel, sanitizeGeminiSchema } from "../src/core/byokClient";
import { MemoryStore } from "../src/core/memoryStore";
import { PermissionPolicy, unwrapToolCall } from "../src/core/permissionPolicy";

describe("ABAPKIT VS Code core", () => {
  it("auto-detects providers from API key prefixes", () => {
    assert.equal(detectProviderFromKey("sk-ant-123")?.provider, "ANTHROPIC");
    assert.equal(detectProviderFromKey("AIzaSy123")?.provider, "GEMINI");
    assert.equal(detectProviderFromKey("sk-or-123")?.baseUrl, "https://openrouter.ai/api/v1");
    assert.equal(detectProviderFromKey("gsk_123")?.baseUrl, "https://api.groq.com/openai/v1");
    assert.equal(detectProviderFromKey("sk-123")?.provider, "OPENAI_COMPATIBLE");
    assert.equal(detectProviderFromKey(""), null);
  });

  it("filters non-chat models and classifies tiers", () => {
    assert.equal(isNonChatModel("gemini-2.5-flash-image"), true);
    assert.equal(isNonChatModel("gemini-2.5-flash-preview-tts"), true);
    assert.equal(isNonChatModel("gemini-2.5-flash"), false);
    assert.equal(classifyTier("claude-haiku-4"), "FAST");
    assert.equal(classifyTier("gemini-2.5-pro"), "REASONING");
    assert.equal(classifyTier("gpt-4o"), "BALANCED");
  });

  it("unwraps CallSapTool and enforces destructive & package mismatch guards", () => {
    const unwrapped = unwrapToolCall("CallSapTool", { name: "DeleteObject", args: { object_uri: "/x" } });
    assert.equal(unwrapped.toolName, "DeleteObject");

    const pol = new PermissionPolicy();
    assert.equal(pol.evaluate("Agent", "CallSapTool", { name: "DeleteObject", args: {} }), "ASK_USER");
    assert.equal(pol.evaluate("Ask", "CreateClass", {}), "DENY");
    assert.equal(pol.evaluate("Edit", "CreateClass", {}), "ASK_USER");
    assert.equal(pol.evaluate("Agent", "CreateClass", {}), "ALLOW");

    const warn = pol.formatSummary("CreateProgram", { package: "$TMP" }, "$ZEWM");
    assert.match(warn, /PACKAGE MISMATCH/);
  });

  it("sanitizes Gemini JSON schema keys and persists shared memory", () => {
    const clean = sanitizeGeminiSchema({ type: "object", additionalProperties: false, $schema: "x", properties: {} }) as Record<string, unknown>;
    assert.equal("additionalProperties" in clean, false);
    assert.equal("$schema" in clean, false);

    const tmp = path.join(os.tmpdir(), `abapkit-vscode-mem-${Date.now()}.json`);
    try {
      const store = new MemoryStore(tmp);
      store.setPackage("$zewm");
      store.setTransport("a4hk900123");
      store.addNote("Use I_SalesOrderTP");
      const loaded = store.load();
      assert.equal(loaded.preferredPackage, "$ZEWM");
      assert.equal(loaded.preferredTransport, "A4HK900123");
      assert.deepEqual(loaded.notes, ["Use I_SalesOrderTP"]);
      store.clear();
    } finally {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
  });
});
