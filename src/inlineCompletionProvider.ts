import * as vscode from 'vscode';
import { VllmClient } from './vllmClient';

/**
 * Files that never get inline completions, so their contents are never sent
 * to the model. Users can add more with groot-ai.inlineCompletionExclude;
 * these always apply.
 */
export const DEFAULT_EXCLUDE_PATTERNS = [
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.pfx',
  '**/*.keystore',
  '**/id_rsa*',
  '**/id_ed25519*',
  '**/.npmrc',
  '**/.netrc',
  '**/.pypirc',
  '**/credentials',
  '**/credentials.json',
  '**/*.credentials',
  '**/secrets.{json,yaml,yml,toml,env}',
  '**/*.tfvars',
  '**/*.tfstate',
];

/** Documents the provider is registered for: real files and untitled buffers only. */
export const INLINE_SELECTOR: vscode.DocumentSelector = [{ scheme: 'file' }, { scheme: 'untitled' }];

export function isExcludedDocument(document: vscode.TextDocument): boolean {
  if (document.uri.scheme !== 'file' && document.uri.scheme !== 'untitled') {
    return true;
  }
  const extra = vscode.workspace.getConfiguration('groot-ai').get<string[]>('inlineCompletionExclude', []);
  const patterns = [...DEFAULT_EXCLUDE_PATTERNS, ...(Array.isArray(extra) ? extra : [])];
  return patterns.some(
    (pattern) => typeof pattern === 'string' && vscode.languages.match({ pattern }, document) > 0
  );
}

/**
 * Provides inline (ghost text) code completions.
 *
 * HOW IT WORKS:
 * 1. User types code and pauses (debounce period, default 500ms)
 * 2. We grab text before and after the cursor (prefix/suffix)
 * 3. Send to vLLM's /v1/completions endpoint with FIM (fill-in-middle) format
 * 4. The suggestion appears as gray ghost text at the cursor
 * 5. User presses Tab to accept, or keeps typing to dismiss
 *
 * Every pending wait and request is tied to VS Code's cancellation token,
 * so a new keystroke stops the previous request instead of leaving it
 * running on the GPU.
 */
export class InlineCompletionProvider implements vscode.InlineCompletionItemProvider {
  constructor(private readonly client: VllmClient) {}

  async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionItem[] | undefined> {
    const config = vscode.workspace.getConfiguration('groot-ai');
    if (!config.get<boolean>('inlineCompletionsEnabled', true)) {
      return undefined;
    }
    if (isExcludedDocument(document)) {
      return undefined;
    }

    // Debounce: wait for the user to stop typing. VS Code cancels this
    // token when the user types again, which ends the wait early.
    const debounceMs = Math.max(0, config.get<number>('inlineCompletionDebounceMs', 500));
    const stillWanted = await waitOrCancel(debounceMs, token);
    if (!stillWanted) {
      return undefined;
    }

    // Context: up to 50 lines before and 20 lines after the cursor.
    const prefixRange = new vscode.Range(new vscode.Position(Math.max(0, position.line - 50), 0), position);
    const lastLine = Math.min(document.lineCount - 1, position.line + 20);
    const suffixRange = new vscode.Range(position, document.lineAt(lastLine).range.end);

    const prefix = document.getText(prefixRange);
    const suffix = document.getText(suffixRange);

    // Skip if there's very little context (user just opened an empty file)
    if (prefix.trim().length < 5) {
      return undefined;
    }

    const completion = await this.client.inlineCompletion(prefix, suffix, token);
    if (token.isCancellationRequested || completion.trim().length === 0) {
      return undefined;
    }

    return [new vscode.InlineCompletionItem(completion, new vscode.Range(position, position))];
  }
}

/** Resolves true after ms, or false as soon as the token is cancelled. */
function waitOrCancel(ms: number, token: vscode.CancellationToken): Promise<boolean> {
  if (token.isCancellationRequested) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      sub.dispose();
      resolve(!token.isCancellationRequested);
    }, ms);
    const sub = token.onCancellationRequested(() => {
      clearTimeout(timer);
      sub.dispose();
      resolve(false);
    });
  });
}
