import * as vscode from 'vscode';
import { ApiKeyStore, promptForApiKey } from './apiKeyStore';
import { ChatViewProvider } from './chatViewProvider';
import { INLINE_SELECTOR, InlineCompletionProvider } from './inlineCompletionProvider';
import { ServerControl } from './serverControl';
import { VllmClient } from './vllmClient';

/**
 * Extension entry point.
 *
 * VS Code calls activate() when any activation event fires.
 * We registered "onStartupFinished" in package.json, which means
 * this runs after VS Code has fully loaded, early enough that the sidebar
 * and completions are ready when the user needs them.
 *
 * Every disposable (commands, providers, UI elements) is pushed
 * into context.subscriptions so VS Code cleans them up automatically
 * when the extension deactivates.
 */
export async function activate(context: vscode.ExtensionContext) {
  // --- Secrets ---
  const apiKeys = new ApiKeyStore(context.secrets);
  context.subscriptions.push(apiKeys);
  try {
    await apiKeys.migrateFromSettings();
  } catch {
    // Migration is best-effort; the user can always run "Set API Key".
  }

  const client = new VllmClient(apiKeys);

  // --- Chat Sidebar ---
  const chatProvider = new ChatViewProvider(context.extensionUri, client);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  // --- Inline Completions ---
  // Only real files and untitled buffers: not output panels, git commit
  // boxes, settings editors or other virtual documents.
  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider(INLINE_SELECTOR, new InlineCompletionProvider(client))
  );

  // --- Server Control ---
  const serverControl = new ServerControl(client);
  context.subscriptions.push(serverControl);

  // --- Commands ---
  const register = (id: string, handler: () => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));

  register('groot-ai.newChat', () => chatProvider.clearChat());

  register('groot-ai.explainCode', () =>
    sendSelectedCodeToChat(chatProvider, 'Explain this code in detail. What does it do, and why?')
  );
  register('groot-ai.refactorCode', () =>
    sendSelectedCodeToChat(
      chatProvider,
      'Refactor this code to be cleaner, more readable, and follow best practices. Show the improved version.'
    )
  );
  register('groot-ai.generateTests', () =>
    sendSelectedCodeToChat(chatProvider, 'Generate comprehensive unit tests for this code. Include edge cases.')
  );
  register('groot-ai.fixErrors', () =>
    sendSelectedCodeToChat(chatProvider, 'Find and fix any bugs or errors in this code. Explain what was wrong.')
  );

  register('groot-ai.startServer', () => serverControl.startServer());
  register('groot-ai.stopServer', () => serverControl.stopServer());
  register('groot-ai.serverStatus', () => serverControl.checkStatus());

  register('groot-ai.setApiKey', () => promptForApiKey(apiKeys));
  register('groot-ai.clearApiKey', async () => {
    await apiKeys.clear();
    void vscode.window.showInformationMessage('Groot AI: API key removed from secure storage.');
  });

  // Read the setting each time so the toggle never drifts from settings.json.
  register('groot-ai.toggleInlineCompletion', async () => {
    const config = vscode.workspace.getConfiguration('groot-ai');
    const enabled = !config.get<boolean>('inlineCompletionsEnabled', true);
    await config.update('inlineCompletionsEnabled', enabled, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(`Groot AI: Inline completions ${enabled ? 'enabled' : 'disabled'}`);
  });

  // --- Initial status check ---
  // Quiet: updates the status bar only, no pop-ups on every launch.
  const startupCheck = setTimeout(() => void serverControl.checkStatus(true), 5000);
  context.subscriptions.push({ dispose: () => clearTimeout(startupCheck) });
}

/**
 * Grab selected text from the active editor and send it
 * to the chat sidebar with a prompt prefix.
 */
function sendSelectedCodeToChat(chatProvider: ChatViewProvider, prompt: string) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage('No active editor');
    return;
  }

  const selectedText = editor.document.getText(editor.selection);
  if (!selectedText) {
    void vscode.window.showWarningMessage('No code selected');
    return;
  }

  const language = editor.document.languageId;
  const message = `${prompt}\n\n\`\`\`${language}\n${selectedText}\n\`\`\``;
  return chatProvider.sendMessage(message);
}

export function deactivate() {
  // Nothing to clean up beyond context.subscriptions.
}
