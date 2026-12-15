export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * Rough token estimate: about four characters per token for English and
 * code. Good enough to stay inside the model's context window.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Keep the conversation inside a token budget.
 *
 * The system prompt (if first) and the newest message are always kept.
 * Older turns are dropped from the front until the rest fits. If the newest
 * message alone is over budget it is still sent; the server will say so.
 */
export function trimHistory(messages: ChatMessage[], maxTokens: number): ChatMessage[] {
  if (messages.length === 0) {
    return [];
  }
  const system = messages[0].role === 'system' ? messages[0] : undefined;
  const rest = system ? messages.slice(1) : messages.slice();

  let budget = maxTokens - (system ? estimateTokens(system.content) : 0);
  const kept: ChatMessage[] = [];
  for (let i = rest.length - 1; i >= 0; i--) {
    const cost = estimateTokens(rest[i].content);
    if (kept.length > 0 && cost > budget) {
      break;
    }
    kept.unshift(rest[i]);
    budget -= cost;
  }

  // Never start the window with an assistant turn: drop it so the model sees
  // a user message first.
  while (kept.length > 1 && kept[0].role === 'assistant') {
    kept.shift();
  }

  return system ? [system, ...kept] : kept;
}
