import * as vscode from 'vscode';

/**
 * The "Groot AI" output channel (View → Output → Groot AI).
 *
 * Logs what the extension does (requests, kubectl calls, failures) so
 * problems can be diagnosed without a debugger. Never log the API key,
 * prompts, file contents or model answers: the channel is easy to copy
 * into a bug report.
 */
let channel: vscode.LogOutputChannel | undefined;

export function initLog(context: vscode.ExtensionContext): vscode.LogOutputChannel {
  channel = vscode.window.createOutputChannel('Groot AI', { log: true });
  context.subscriptions.push(channel);
  return channel;
}

export const log = {
  info: (message: string) => channel?.info(message),
  warn: (message: string) => channel?.warn(message),
  error: (message: string, err?: unknown) =>
    channel?.error(err === undefined ? message : `${message}: ${err instanceof Error ? err.message : String(err)}`),
  show: () => channel?.show(true),
};
