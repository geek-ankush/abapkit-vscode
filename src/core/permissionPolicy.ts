export type ChatMode = "Ask" | "Edit" | "Agent";
export type PermissionDecision = "ALLOW" | "DENY" | "ASK_USER";
export type UserApproval = "ALLOW_ONCE" | "ALLOW_SESSION" | "DENY";

const MUTATING_PREFIXES = [
  "Create", "Modify", "SmartModify", "Patch", "Delete", "Activate",
  "Release", "ProposeAndDeploy", "RunClass", "ApplyHelperUpgrade",
  "Publish", "Unpublish",
];
const DESTRUCTIVE_TOOLS = new Set(["DeleteObject", "DeleteServiceBinding"]);

export function isMutatingTool(name: string): boolean {
  if (!name) return false;
  if (name === "CallSapTool") return true;
  return MUTATING_PREFIXES.some((p) => name.startsWith(p));
}

export function isDestructiveTool(name: string): boolean {
  return DESTRUCTIVE_TOOLS.has(name);
}

export function unwrapToolCall(toolName: string, args: Record<string, unknown>): { toolName: string; args: Record<string, unknown> } {
  let curName = toolName || "";
  let curArgs = args || {};
  let guard = 0;
  while (curName.toLowerCase() === "callsaptool" && guard++ < 5) {
    if (typeof curArgs.name !== "string" || !curArgs.name.trim()) break;
    curName = curArgs.name.trim();
    curArgs = (curArgs.args && typeof curArgs.args === "object") ? (curArgs.args as Record<string, unknown>) : {};
  }
  return { toolName: curName, args: curArgs };
}

export class PermissionPolicy {
  private readonly sessionAllowed = new Set<string>();

  allowForSession(toolName: string): void {
    if (toolName) this.sessionAllowed.add(toolName);
  }

  resetSession(): void {
    this.sessionAllowed.clear();
  }

  evaluate(mode: ChatMode, toolName: string, args: Record<string, unknown> = {}): PermissionDecision {
    const resolved = unwrapToolCall(toolName, args);
    if (!isMutatingTool(resolved.toolName)) return "ALLOW";
    if (mode === "Ask") return "DENY";
    if (isDestructiveTool(resolved.toolName)) return "ASK_USER";
    if (this.sessionAllowed.has(resolved.toolName)) return "ALLOW";
    if (mode === "Agent") return "ALLOW";
    return "ASK_USER";
  }

  formatSummary(toolName: string, args: Record<string, unknown>, expectedPackage?: string): string {
    const lines: string[] = [];
    const rawPkg = args?.package;
    if (expectedPackage && typeof rawPkg === "string" && rawPkg.trim().toUpperCase() !== expectedPackage.trim().toUpperCase()) {
      lines.push(`⚠ PACKAGE MISMATCH: expected ${expectedPackage.toUpperCase()}, tool requests ${rawPkg.toUpperCase()}!`);
    }
    const json = JSON.stringify(args ?? {});
    lines.push(`${toolName}  ${json.length > 360 ? `${json.slice(0, 360)}...` : json}`);
    return lines.join("\n");
  }
}
