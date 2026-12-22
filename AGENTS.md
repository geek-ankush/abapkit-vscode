# AGENTS.md — AI Memory & Architecture Context (`abapkit-vscode`)

Persistent technical memory for AI coding agents working on **`abapkit-vscode`** (currently **v1.0.2**).

## Status & Verification
- Last verified: `npm run build && npm test` → **4 / 4 passing**; packaged as `abapkit-vscode-1.0.2.vsix`.

## Key Lessons Learned
1. **`classifyTier()` bug fix:** `"gemini-2.5-pro"` previously matched `"mini"` inside `"gemini"`; always use delimiter-bounded regexes when classifying model names.
2. **Agent execution quality:** system prompt enforces **`ACT BY DEFAULT`** + **strict syntax-first per-object lifecycle** (create → syntax check → fix → next object → batch activate), plus a 2-failure `[LOOP GUARD]`, 3,500-char tool-output truncation, and auto-compaction over 24k tokens.
3. **UX feedback:** `Send` switches to `Steer…` with a live elapsed timer `(1s)`, `(2s)`… while running.
4. **Separate from ADT extension:** `abapkit-adt-vscode` provides the Eclipse ADT-style explorer/editors; this extension provides the BYOK AI Chat sidebar.

## Companion Repositories
- `geek-ankush/abapkit-mcp`
- `geek-ankush/abapkit-adt-vscode`
- `geek-ankush/abapkit-eclipse-plugin`
