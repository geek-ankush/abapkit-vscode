# ABAPKIT AI

Clean Core **SAP ABAP, CDS, RAP & ADT** AI assistant for VS Code — powered by your own API key (**Anthropic Claude**, **OpenAI / OpenAI-compatible**, or **Google Gemini**) and the local **`abapkit-mcp`** MCP server (106 SAP ADT tools).

## Highlights

- **Bring Your Own Key (BYOK):** Paste any supported API key (`sk-ant-`, `AIza`, `sk-or-`, `gsk_`, `sk-`). Provider and available models are auto-detected, and credentials are stored securely in **VS Code SecretStorage**.
- **SAP ADT Integration:** Connect directly to your SAP system with 106 ADT tools covering ABAP classes/programs/includes, CDS views, BDEFs, service definitions/bindings, ATC checks, ABAP Unit tests, ST22 dumps, and debugging.
- **Permission Modes (`Ask` / `Edit` / `Agent`):** Inline approval cards with `CallSapTool` unwrapping, destructive action guards (`DeleteObject`, `DeleteServiceBinding`), and package mismatch warnings.
- **Rich Chat Sidebar:** Collapsible Thought Process drawer, Markdown code blocks with **`Copy`** and **`Apply`** (native `Ctrl+Z` undo via `WorkspaceEdit`), live mid-run steering, **`Retry`** / **`Continue`**, token meter, and **`Stop`** cancellation.
- **Clean Core & Shared Memory:** Shared `~/.abapkit/memory.json` and project rules (`ABAPKIT.md` / `CLAUDE.md`) compatible with both the Eclipse plugin and Claude Code.

## Getting Started

1. Click the **ABAPKIT AI** icon in the Activity Bar (or press **`Ctrl+Alt+K`**).
2. Open the **`Key`** drawer and enter your API key.
3. Open the **`SAP`** drawer and configure your SAP ADT system details (password is stored in SecretStorage).
4. Start chatting, or highlight code in any editor and right-click for **ABAPKIT AI** actions.

## Keyboard Shortcuts

| Command | Shortcut (Windows/Linux) | Shortcut (macOS) |
| --- | --- | --- |
| Open Chat | `Ctrl+Alt+K` | `Cmd+Alt+K` |
| Explain Selection | `Ctrl+Alt+X` | `Cmd+Alt+X` |

Right-click selected code in the editor for **Explain Selection**, **Fix Selection**, **Review Selection**, and **Trace Z\*/Y\* References**.

## Slash Commands

| Command | Description |
| --- | --- |
| `/help` | Show available commands |
| `/pkg <PKG>` | Set preferred SAP package |
| `/tr <TR>` | Set preferred transport request |
| `/remember <note>` | Save a project note to shared memory |
| `/memory` | View saved memory |
| `/forget` | Clear saved memory |
| `/atc` | Run ATC check on the current context |
| `/dump` | Analyze ST22 runtime dumps |
| `/debug` | Inspect active debugger context |
| `/test` | Run ABAP Unit tests |
| `/compact` | Compact conversation history |
| `/retry` / `/continue` | Retry or continue the last turn |
| `/reload` | Reload MCP server tools |
| `/clear` | Clear chat history |

## Settings

Search for **`abapkit`** in VS Code Settings (`Ctrl+,`) to configure:

- `abapkit.mcpServerPath` — Path to `abapkit-mcp/dist/src/index.js`
- `abapkit.leanTools` — Lean tool mode (52 core + 3 meta tools) to save tokens
- `abapkit.sapUrl`, `abapkit.sapClient`, `abapkit.sapSysnr`, `abapkit.sapUser`
- `abapkit.tlsVerify` — Verify SAP TLS certificates (enabled by default)
- `abapkit.atcDefaultVariant` & `abapkit.atcAutoCheck`
- `abapkit.cleanCoreEnabled` — Enforce Clean Core & released CDS guidelines
- `abapkit.maxToolSteps` — Max tool steps per turn (`0` = unlimited)
