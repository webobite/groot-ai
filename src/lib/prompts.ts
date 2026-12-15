/**
 * Prompt builders for editor commands. Pure functions (no vscode import)
 * so they can be unit-tested with node:test.
 */

export interface DiagnosticInfo {
  /** 1-based line number, as shown in the editor. */
  line: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source?: string;
  code?: string;
}

const SEVERITY_ORDER: Record<DiagnosticInfo['severity'], number> = { error: 0, warning: 1, info: 2, hint: 3 };

/** Most diagnostics included in one prompt, so a noisy file can't flood the context. */
export const MAX_DIAGNOSTICS = 20;

/**
 * Turn editor diagnostics into a short list the model can act on:
 * errors first, then by line, one per line, duplicates removed.
 */
export function formatDiagnostics(items: DiagnosticInfo[], max = MAX_DIAGNOSTICS): string {
  const seen = new Set<string>();
  const unique = items
    .slice()
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.line - b.line)
    .filter((d) => {
      const key = `${d.line}|${d.severity}|${d.message}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });

  const lines = unique.slice(0, max).map((d) => {
    const origin = [d.source, d.code].filter(Boolean).join(' ');
    const message = d.message.replace(/\s+/g, ' ').trim();
    return `- Line ${d.line} (${d.severity}${origin ? `, ${origin}` : ''}): ${message}`;
  });
  if (unique.length > max) {
    lines.push(`- …and ${unique.length - max} more`);
  }
  return lines.join('\n');
}

/** Build the "Fix errors" prompt, with the editor's own diagnostics when there are any. */
export function buildFixErrorsPrompt(
  code: string,
  language: string,
  startLine: number,
  diagnostics: DiagnosticInfo[]
): string {
  const intro = 'Find and fix any bugs or errors in this code. Explain what was wrong.';
  const fence = codeFence(code);
  const block = `${fence}${language}\n${code}\n${fence}`;
  if (diagnostics.length === 0) {
    return `${intro}\n\n${block}`;
  }
  return (
    `${intro} The editor reports these problems (line numbers are from the file; the code starts at line ${startLine}):\n\n` +
    `${formatDiagnostics(diagnostics)}\n\n${block}`
  );
}

export interface FilePromptResult {
  prompt: string;
  truncated: boolean;
}

/**
 * Build a question about a whole file. Content past maxChars is cut at a
 * line boundary and the model is told so, rather than silently dropped.
 */
export function buildFileQuestionPrompt(
  question: string,
  fileName: string,
  language: string,
  content: string,
  maxChars: number
): FilePromptResult {
  let body = content;
  let truncated = false;
  if (body.length > maxChars) {
    const cut = body.lastIndexOf('\n', maxChars);
    body = body.slice(0, cut > 0 ? cut : maxChars);
    truncated = true;
  }
  const fence = codeFence(body);
  const note = truncated ? `\n\n(The file is long; only the first ${body.split('\n').length} lines are included.)` : '';
  const prompt = `${question.trim()}\n\nFile: ${fileName}\n\n${fence}${language}\n${body}\n${fence}${note}`;
  return { prompt, truncated };
}

/** A code fence longer than any run of backticks inside the code, so the block can't end early. */
export function codeFence(code: string): string {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}
