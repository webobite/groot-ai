import * as vscode from 'vscode';
import { log } from './log';
import { ApiKeyStore } from './apiKeyStore';
import { AbortError, requestText, streamText } from './lib/httpClient';
import { ChatMessage } from './lib/history';
import { SseParser } from './lib/sse';
import { isHttpUrl, isInsecureRemoteUrl } from './lib/url';

export type { ChatMessage } from './lib/history';

export interface ChatResult {
  text: string;
  cancelled: boolean;
}

const HEALTH_TIMEOUT_MS = 5_000;
const INLINE_TIMEOUT_MS = 15_000;
const CHAT_FIRST_BYTE_TIMEOUT_MS = 60_000;
const CHAT_IDLE_TIMEOUT_MS = 60_000;

/** Turn a VS Code cancellation token into an AbortSignal. */
export function toAbortSignal(token?: vscode.CancellationToken): { signal?: AbortSignal; dispose: () => void } {
  if (!token) {
    return { signal: undefined, dispose: () => undefined };
  }
  const controller = new AbortController();
  if (token.isCancellationRequested) {
    controller.abort();
  }
  const sub = token.onCancellationRequested(() => controller.abort());
  return { signal: controller.signal, dispose: () => sub.dispose() };
}

/**
 * OpenAI-compatible API client for the vLLM inference server.
 *
 * WHY OpenAI-compatible: vLLM exposes the same /v1/chat/completions
 * and /v1/completions endpoints as OpenAI's API, so the same client works
 * against any compatible server, and the streaming format (SSE with
 * `data:` JSON lines) is identical.
 */
export class VllmClient {
  private static warnedInsecureUrls = new Set<string>();
  private lastInlineError?: string;

  constructor(private readonly apiKeys: ApiKeyStore) {}

  private getConfig() {
    const config = vscode.workspace.getConfiguration('groot-ai');
    const serverUrl = config.get<string>('serverUrl', 'http://localhost:8000').replace(/\/+$/, '');
    if (!isHttpUrl(serverUrl)) {
      throw new Error(`groot-ai.serverUrl "${serverUrl}" must start with http:// or https://`);
    }
    if (isInsecureRemoteUrl(serverUrl) && !VllmClient.warnedInsecureUrls.has(serverUrl)) {
      VllmClient.warnedInsecureUrls.add(serverUrl);
      void vscode.window.showWarningMessage(
        `Groot AI: ${serverUrl} is plain HTTP on another machine, so your code and API key travel unencrypted. ` +
          'Use port-forward (http://localhost:8000) or an https:// URL.'
      );
    }
    return {
      serverUrl,
      modelName: config.get<string>('modelName', 'Qwen/Qwen2.5-Coder-7B-Instruct'),
      maxTokens: config.get<number>('maxTokens', 2048),
      temperature: config.get<number>('temperature', 0.1),
    };
  }

  private async headers(json: boolean): Promise<Record<string, string>> {
    const apiKey = await this.apiKeys.get();
    return {
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
  }

  /**
   * Check if the vLLM server is reachable and responding.
   * Hits the /v1/models endpoint which lists available models.
   */
  async healthCheck(): Promise<{ ok: boolean; models?: string[]; error?: string }> {
    try {
      const { serverUrl } = this.getConfig();
      const response = await requestText(`${serverUrl}/v1/models`, {
        method: 'GET',
        headers: await this.headers(false),
        timeoutMs: HEALTH_TIMEOUT_MS,
      });
      const data = JSON.parse(response) as { data?: Array<{ id?: unknown }> };
      const models = (data.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean);
      return { ok: true, models };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.warn(`Health check failed: ${error}`);
      return { ok: false, error };
    }
  }

  /**
   * Send a chat completion request with streaming. onToken fires for each
   * token as it arrives. Cancelling the token stops the request and returns
   * what was received so far.
   */
  async chatCompletion(
    messages: ChatMessage[],
    onToken: (token: string) => void,
    cancellation?: vscode.CancellationToken
  ): Promise<ChatResult> {
    const config = this.getConfig();
    const body = JSON.stringify({
      model: config.modelName,
      messages,
      max_tokens: config.maxTokens,
      temperature: config.temperature,
      stream: true,
    });

    const parser = new SseParser();
    let text = '';
    const emit = (tokens: string[]) => {
      for (const t of tokens) {
        text += t;
        onToken(t);
      }
    };

    const { signal, dispose } = toAbortSignal(cancellation);
    try {
      await streamText(
        `${config.serverUrl}/v1/chat/completions`,
        {
          method: 'POST',
          headers: await this.headers(true),
          body,
          firstByteTimeoutMs: CHAT_FIRST_BYTE_TIMEOUT_MS,
          idleTimeoutMs: CHAT_IDLE_TIMEOUT_MS,
          signal,
        },
        (chunk) => emit(parser.feed(chunk))
      );
      emit(parser.flush());
      return { text, cancelled: false };
    } catch (err) {
      if (err instanceof AbortError) {
        log.info('Chat request stopped by the user');
        return { text, cancelled: true };
      }
      log.error('Chat request failed', err);
      throw err;
    } finally {
      dispose();
    }
  }

  /**
   * Non-streaming fill-in-the-middle completion for inline suggestions,
   * using /v1/completions with Qwen2.5-Coder's FIM tokens. Returns '' on
   * any failure: inline completions should never interrupt the user.
   */
  async inlineCompletion(prefix: string, suffix: string, cancellation?: vscode.CancellationToken): Promise<string> {
    const { signal, dispose } = toAbortSignal(cancellation);
    try {
      const config = this.getConfig();
      const body = JSON.stringify({
        model: config.modelName,
        prompt: `<|fim_prefix|>${prefix}<|fim_suffix|>${suffix}<|fim_middle|>`,
        max_tokens: 256,
        temperature: 0.0,
        stop: ['\n\n', '<|fim_pad|>', '<|endoftext|>', '<|file_sep|>'],
        stream: false,
      });
      const response = await requestText(`${config.serverUrl}/v1/completions`, {
        method: 'POST',
        headers: await this.headers(true),
        body,
        timeoutMs: INLINE_TIMEOUT_MS,
        signal,
      });
      const data = JSON.parse(response) as { choices?: Array<{ text?: unknown }> };
      const text = data.choices?.[0]?.text;
      // Keep leading whitespace and newlines: they carry indentation and
      // line breaks. Only trailing whitespace is dropped.
      this.lastInlineError = undefined;
      return typeof text === 'string' ? text.trimEnd() : '';
    } catch (err) {
      // Log each new kind of failure once, not on every keystroke.
      const message = err instanceof Error ? err.message : String(err);
      if (!(err instanceof AbortError) && message !== this.lastInlineError) {
        this.lastInlineError = message;
        log.warn(`Inline completion failed: ${message}`);
      }
      return '';
    } finally {
      dispose();
    }
  }
}
