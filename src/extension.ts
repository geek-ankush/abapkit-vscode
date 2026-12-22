import * as vscode from "vscode";
import { AbapKitChatViewProvider } from "./chatViewProvider";

let provider: AbapKitChatViewProvider | undefined;

export function activate(context: vscode.ExtensionContext): void {
  provider = new AbapKitChatViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(AbapKitChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("abapkit.openChat", () => vscode.commands.executeCommand("abapkit.chatView.focus")),
  );

  const registerSelectionAction = (cmd: string, instruction: string) =>
    vscode.commands.registerCommand(cmd, async () => {
      const ed = vscode.window.activeTextEditor;
      const selected = ed && !ed.selection.isEmpty ? ed.document.getText(ed.selection) : "";
      const prompt = selected ? `${instruction}\n\n\`\`\`abap\n${selected}\n\`\`\`` : instruction;
      await provider?.sendExternalPrompt(prompt);
    });

  context.subscriptions.push(
    registerSelectionAction("abapkit.explainCode", "Explain this ABAP code clearly, including side effects and SAP APIs touched."),
    registerSelectionAction("abapkit.fixCode", "Find bugs or syntax issues in this ABAP code and provide a clean corrected version."),
    registerSelectionAction("abapkit.reviewCode", "Review this ABAP code for Clean Core compliance, performance, and security."),
    registerSelectionAction("abapkit.whereUsed", "Trace all references to any custom Z*/Y* objects in this selection using WhereUsed and CodeSearch."),
  );
}

export function deactivate(): void {
  provider?.dispose();
  provider = undefined;
}
