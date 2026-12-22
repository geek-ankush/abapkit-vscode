# CLAUDE.md — ABAPKIT AI Chat for VS Code (`abapkit-vscode`)

VS Code **BYOK AI Chat Sidebar** extension connecting to the local **`abapkit-mcp`** stdio MCP server.

## Quick Commands

```bash
npm install
npm run build      # compiles TypeScript -> dist/
npm test           # runs node:test suite (dist/test/unit.test.js)
npx --yes @vscode/vsce package --skip-license --allow-missing-repository
```

## Architecture
- `src/extension.ts` — extension activation, command registration, webview provider setup
- `src/chatViewProvider.ts` — BYOK chat sidebar UI, `SecretStorage` credentials, live elapsed timer (`Send` → `Steer…`)
- `src/core/byokClient.ts` — Anthropic / OpenAI-compatible / Gemini client + `classifyTier()` model routing
- `src/core/mcpClient.ts` — stdio JSON-RPC client spawning `abapkit-mcp`
- `src/core/orchestrator.ts` — `ACT BY DEFAULT` + syntax-first per-object lifecycle, 2-failure `[LOOP GUARD]`, 3,500-char tool output truncation, auto-compaction over 24k tokens
- `src/core/memoryStore.ts` — persistent project/session memory
- `src/core/permissionPolicy.ts` — confirmation & safety guards

## Packaging Gotchas
- **Extension icon** (`package.json` `icon`) must be **PNG** (`icons/abapkit-logo.png`) — `vsce` rejects SVG icons.
- **Activity Bar icon** uses transparent monochrome `currentColor` SVG (`icons/abapkit-activity.svg`).
- **`main`** must point to `./dist/src/extension.js` (matches `tsc` output layout).
- Keep user-facing docs in `README.md` and developer/build notes in `DEVELOPMENT.md` (excluded via `.vscodeignore`).

## Rules
- Never commit API keys, SAP passwords, real hostnames, or `.vsix` artifacts.
- Run `npm run build && npm test` after every change.
