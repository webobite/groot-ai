import * as vscode from 'vscode';
import { ApiKeyStore, promptForApiKey } from './apiKeyStore';
import { ChatViewProvider } from './chatViewProvider';
import { INLINE_SELECTOR, InlineCompletionProvider, isExcludedDocument } from './inlineCompletionProvider';
import { initLog, log } from './log';
import { DiagnosticInfo, buildFileQuestionPrompt, buildFixErrorsPrompt, codeFence } from './lib/prompts';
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
/** Characters of a file sent with "Ask About This File" (about 6,000 tokens). */
const MAX_FILE_CHARS = 24_000;

export async function activate(context: vscode.ExtensionContext) {
  initLog(context);
  log.info(`Groot AI ${context.extension.packageJSON.version as string} activated`);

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
  context.subscriptions.push(serverControl.onDidChangeStatus((status) => chatProvider.setServerStatus(status)));
  chatProvider.setServerStatus(serverControl.currentStatus);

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
  register('groot-ai.fixErrors', () => fixErrorsInSelection(chatProvider));
  register('groot-ai.askAboutFile', () => askAboutCurrentFile(chatProvider));
  register('groot-ai.showLogs', () => log.show());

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
  const fence = codeFence(selectedText);
  const message = `${prompt}\n\n${fence}${language}\n${selectedText}\n${fence}`;
  return chatProvider.sendMessage(message);
}

const SEVERITY_NAMES: Record<vscode.DiagnosticSeverity, DiagnosticInfo['severity']> = {
  [vscode.DiagnosticSeverity.Error]: 'error',
  [vscode.DiagnosticSeverity.Warning]: 'warning',
  [vscode.DiagnosticSeverity.Information]: 'info',
  [vscode.DiagnosticSeverity.Hint]: 'hint',
};

/**
 * "Fix Errors": send the selection together with the problems VS Code
 * already reports for those lines (compiler errors, lint warnings), so the
 * model fixes the real errors instead of guessing.
 */
function fixErrorsInSelection(chatProvider: ChatViewProvider) {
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

  // Hints are mostly style suggestions; leave them out.
  const diagnostics: DiagnosticInfo[] = vscode.languages
    .getDiagnostics(editor.document.uri)
    .filter((d) => d.severity !== vscode.DiagnosticSeverity.Hint && d.range.intersection(editor.selection) !== undefined)
    .map((d) => ({
      line: d.range.start.line + 1,
      severity: SEVERITY_NAMES[d.severity],
      message: d.message,
      source: d.source,
      code: typeof d.code === 'object' ? String(d.code.value) : d.code === undefined ? undefined : String(d.code),
    }));
  log.info(`Fix errors: ${diagnostics.length} problem(s) in the selection`);

  const prompt = buildFixErrorsPrompt(
    selectedText,
    editor.document.languageId,
    editor.selection.start.line + 1,
    diagnostics
  );
  return chatProvider.sendMessage(prompt);
}

/**
 * "Ask About This File": ask a question with the whole active file as
 * context. Files that usually hold secrets (.env, keys, the user's own
 * exclude patterns) are never sent, the same rule as inline completions.
 */
async function askAboutCurrentFile(chatProvider: ChatViewProvider) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage('No active editor');
    return;
  }
  const document = editor.document;
  if (isExcludedDocument(document)) {
    void vscode.window.showWarningMessage(
      'Groot: this file matches your excluded patterns (it may hold secrets), so it is not sent.'
    );
    return;
  }
  if (document.getText().trim() === '') {
    void vscode.window.showWarningMessage('Groot: this file is empty.');
    return;
  }

  const question = await vscode.window.showInputBox({
    prompt: `Ask Groot about ${vscode.workspace.asRelativePath(document.uri)}`,
    placeHolder: 'What does this file do?',
    value: 'What does this file do, and is there anything wrong with it?',
  });
  if (!question?.trim()) {
    return;
  }

  const { prompt, truncated } = buildFileQuestionPrompt(
    question,
    vscode.workspace.asRelativePath(document.uri),
    document.languageId,
    document.getText(),
    MAX_FILE_CHARS
  );
  if (truncated) {
    void vscode.window.showInformationMessage('Groot: the file is long, so only its beginning was sent.');
  }
  return chatProvider.sendMessage(prompt);
}

export function deactivate() {
  // Nothing to clean up beyond context.subscriptions.
}
