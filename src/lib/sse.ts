/**
 * Incremental parser for the Server-Sent Events stream that vLLM (and any
 * OpenAI-compatible server) sends for streaming chat completions.
 *
 * Feed it text as it arrives; it returns the content tokens found in every
 * complete `data:` line and keeps any partial line for the next call.
 * Call flush() when the stream ends so a final line without a trailing
 * newline is not lost.
 */
export class SseParser {
  private buffer = '';
  private done = false;

  /** True once the server has sent `data: [DONE]`. */
  get isDone(): boolean {
    return this.done;
  }

  feed(text: string): string[] {
    this.buffer += text;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';
    return this.parseLines(lines);
  }

  flush(): string[] {
    const rest = this.buffer;
    this.buffer = '';
    return rest ? this.parseLines([rest]) : [];
  }

  private parseLines(lines: string[]): string[] {
    const tokens: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(':')) {
        continue;
      }
      if (!trimmed.startsWith('data:')) {
        continue;
      }
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') {
        this.done = true;
        continue;
      }
      try {
        const json = JSON.parse(payload) as {
          choices?: Array<{ delta?: { content?: unknown } }>;
        };
        const content = json.choices?.[0]?.delta?.content;
        if (typeof content === 'string' && content.length > 0) {
          tokens.push(content);
        }
      } catch {
        // A malformed chunk is skipped rather than failing the whole answer.
      }
    }
    return tokens;
  }
}
