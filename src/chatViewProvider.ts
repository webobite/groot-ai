import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { VllmClient } from './vllmClient';
import { ChatMessage, trimHistory } from './lib/history';
import type { ServerStatus } from './serverControl';

/**
 * Webview provider for the Groot AI chat sidebar.
 * 
 * WHY Webview: VS Code's native tree views are great for file lists
 * but terrible for rich content like chat messages with code blocks,
 * markdown formatting, and streaming text. A webview gives us full
 * HTML/CSS/JS control inside the sidebar panel, which is how all
 * major AI extensions (Copilot Chat, Cody, Continue) build their UIs.
 * 
 * Communication between the extension (Node.js) and the webview
 * (browser sandbox) happens via message passing:
 *   - Extension → Webview: panel.webview.postMessage(msg)
 *   - Webview → Extension: vscode.postMessage(msg)
 */
const SYSTEM_PROMPT =
  'You are Groot AI, an expert coding assistant. You help with code generation, debugging, refactoring, and explanation. ' +
  'Always provide clear, well-commented code. When showing code, use markdown code blocks with the appropriate language tag. ' +
  'Be concise but thorough.';

/** Tokens kept free for the answer and for the estimate being rough. */
const RESPONSE_MARGIN_TOKENS = 512;

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'groot-ai.chatView';
  private webviewView?: vscode.WebviewView;
  private chatHistory: ChatMessage[] = [];
  private busy = false;
  private currentRequest?: vscode.CancellationTokenSource;
  private viewReady?: { promise: Promise<void>; resolve: () => void };
  private serverStatus: ServerStatus = 'unknown';

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly client: VllmClient
  ) {}

  /**
   * Called by VS Code when the sidebar panel becomes visible.
   * We set up the webview HTML and message handlers here.
   */
  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ) {
    this.webviewView = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = this.getWebviewHtml(webviewView.webview);

    // Handle messages from the webview. Treat every field as untrusted input.
    webviewView.webview.onDidReceiveMessage(async (message: unknown) => {
      if (!message || typeof message !== 'object') {
        return;
      }
      const msg = message as { type?: unknown; text?: unknown; code?: unknown };
      switch (msg.type) {
        case 'sendMessage':
          if (typeof msg.text === 'string' && msg.text.trim()) {
            await this.handleUserMessage(msg.text);
          }
          break;
        case 'stopGeneration':
          this.currentRequest?.cancel();
          break;
        case 'clearChat':
          this.clearChat();
          break;
        case 'refreshStatus':
          await vscode.commands.executeCommand('groot-ai.serverStatus');
          break;
        case 'insertCode':
          if (typeof msg.code === 'string') {
            await this.insertCodeInEditor(msg.code);
          }
          break;
        case 'copyCode':
          if (typeof msg.code === 'string') {
            await vscode.env.clipboard.writeText(msg.code);
            void vscode.window.showInformationMessage('Code copied to clipboard');
          }
          break;
      }
    });

    webviewView.onDidDispose(() => {
      this.webviewView = undefined;
      this.viewReady = undefined;
      this.currentRequest?.cancel();
    });

    this.postServerStatus();
    this.viewReady?.resolve();
  }

  /** Show the server state as the dot in the chat header. */
  setServerStatus(status: ServerStatus) {
    this.serverStatus = status;
    this.postServerStatus();
  }

  private postServerStatus() {
    void this.webviewView?.webview.postMessage({ type: 'serverStatus', status: this.serverStatus });
  }

  /** Open the chat view (if needed) and wait until it can receive messages. */
  private async ensureView(): Promise<boolean> {
    if (this.webviewView) {
      this.webviewView.show?.(true);
      return true;
    }
    if (!this.viewReady) {
      let resolve: () => void = () => undefined;
      const promise = new Promise<void>((r) => (resolve = r));
      this.viewReady = { promise, resolve };
    }
    await vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`);
    const timeout = new Promise<void>((r) => setTimeout(r, 5000));
    await Promise.race([this.viewReady.promise, timeout]);
    return this.webviewView !== undefined;
  }

  /**
   * Send a message programmatically (from context menu commands).
   */
  async sendMessage(text: string) {
    if (this.busy) {
      void vscode.window.showInformationMessage('Groot is still answering. Stop it or wait for it to finish.');
      return;
    }
    if (!(await this.ensureView())) {
      void vscode.window.showErrorMessage('Groot: could not open the chat view.');
      return;
    }
    this.webviewView?.webview.postMessage({ type: 'userMessage', text });
    await this.handleUserMessage(text);
  }

  /**
   * Clear chat history and UI.
   */
  clearChat() {
    this.currentRequest?.cancel();
    this.chatHistory = [];
    this.webviewView?.webview.postMessage({ type: 'clearChat' });
  }

  /** The history to send, trimmed to fit the model's context window. */
  private historyForRequest(): ChatMessage[] {
    const config = vscode.workspace.getConfiguration('groot-ai');
    const contextTokens = config.get<number>('maxContextTokens', 16384);
    const maxTokens = config.get<number>('maxTokens', 2048);
    const budget = Math.max(1024, contextTokens - maxTokens - RESPONSE_MARGIN_TOKENS);
    return trimHistory(this.chatHistory, budget);
  }

  /**
   * Core message handling: add user message to history, stream
   * the response from vLLM, and update the webview in real-time.
   */
  private async handleUserMessage(text: string) {
    if (this.busy) {
      return;
    }
    this.busy = true;

    if (this.chatHistory.length === 0) {
      this.chatHistory.push({ role: 'system', content: SYSTEM_PROMPT });
    }
    const userMessage: ChatMessage = { role: 'user', content: text };
    this.chatHistory.push(userMessage);

    const request = new vscode.CancellationTokenSource();
    this.currentRequest = request;
    this.webviewView?.webview.postMessage({ type: 'responseStart' });

    try {
      const result = await this.client.chatCompletion(
        this.historyForRequest(),
        (token) => this.webviewView?.webview.postMessage({ type: 'responseToken', token }),
        request.token
      );

      if (result.text) {
        this.chatHistory.push({ role: 'assistant', content: result.text });
      } else {
        // Nothing came back (stopped straight away): forget the question too.
        this.removeMessage(userMessage);
      }
      this.webviewView?.webview.postMessage({ type: 'responseEnd', cancelled: result.cancelled });
    } catch (err) {
      // Don't keep a question that never got an answer in the history.
      this.removeMessage(userMessage);
      this.webviewView?.webview.postMessage({
        type: 'responseError',
        error: err instanceof Error ? err.message : 'Failed to connect to inference server',
      });
    } finally {
      request.dispose();
      if (this.currentRequest === request) {
        this.currentRequest = undefined;
      }
      this.busy = false;
    }
  }

  private removeMessage(message: ChatMessage) {
    const index = this.chatHistory.lastIndexOf(message);
    if (index >= 0) {
      this.chatHistory.splice(index, 1);
    }
  }

  /**
   * Insert code from a chat response into the active editor.
   */
  private async insertCodeInEditor(code: string) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage('No active editor to insert code into');
      return;
    }
    await editor.edit((editBuilder) => {
      editBuilder.replace(editor.selection, code);
    });
  }

  /**
   * Build the webview HTML.
   *
   * WHY inline HTML: VS Code webviews are sandboxed iframes. External
   * resources require explicit CSP configuration and URI conversion.
   * For a self-contained chat UI, inlining everything is simpler and
   * more reliable. The CSP allows only scripts and styles carrying this
   * render's nonce, so inline event handlers (onclick="...") are blocked;
   * all clicks are handled by listeners inside the nonce script.
   */
  private getWebviewHtml(_webview: vscode.Webview): string {
    const nonce = getNonce();

    return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <style nonce="${nonce}">
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
      display: flex;
      flex-direction: column;
      height: 100vh;
      overflow: hidden;
    }

    /* Header */
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 12px;
      border-bottom: 1px solid var(--vscode-panel-border);
      flex-shrink: 0;
    }
    .header h3 {
      font-size: 12px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      opacity: 0.8;
    }
    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--vscode-testing-iconFailed);
    }
    .status-dot {
      cursor: pointer;
      border: none;
      padding: 0;
    }
    .status-dot.online {
      background: var(--vscode-testing-iconPassed);
    }
    .status-dot.starting, .status-dot.stopping {
      background: var(--vscode-testing-iconQueued, var(--vscode-editorWarning-foreground));
      animation: pulse 1.2s ease-in-out infinite;
    }
    .status-dot.unknown {
      background: var(--vscode-descriptionForeground);
    }
    @keyframes pulse {
      50% { opacity: 0.35; }
    }

    /* Messages area */
    .messages {
      flex: 1;
      overflow-y: auto;
      padding: 12px;
    }
    .message {
      margin-bottom: 16px;
      animation: fadeIn 0.2s ease;
    }
    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(4px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .message-role {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 4px;
      color: var(--vscode-textLink-foreground);
    }
    .message.user .message-role {
      color: var(--vscode-terminal-ansiGreen);
    }
    .message-content {
      line-height: 1.5;
      white-space: pre-wrap;
      word-wrap: break-word;
    }
    .message-content p {
      margin-bottom: 8px;
    }

    /* Code blocks */
    .code-block-wrapper {
      position: relative;
      margin: 8px 0;
      border-radius: 6px;
      overflow: hidden;
      border: 1px solid var(--vscode-panel-border);
    }
    .code-block-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 4px 10px;
      background: var(--vscode-editor-background);
      border-bottom: 1px solid var(--vscode-panel-border);
      font-size: 11px;
      opacity: 0.7;
    }
    .code-block-actions button {
      background: none;
      border: none;
      color: var(--vscode-foreground);
      cursor: pointer;
      padding: 2px 8px;
      border-radius: 3px;
      font-size: 11px;
      opacity: 0.7;
    }
    .code-block-actions button:hover {
      background: var(--vscode-toolbar-hoverBackground);
      opacity: 1;
    }
    pre.code-block {
      background: var(--vscode-editor-background);
      padding: 12px;
      overflow-x: auto;
      font-family: var(--vscode-editor-font-family);
      font-size: var(--vscode-editor-font-size);
      line-height: 1.4;
      margin: 0;
    }

    /* Streaming cursor */
    .cursor {
      display: inline-block;
      width: 2px;
      height: 1em;
      background: var(--vscode-editorCursor-foreground);
      animation: blink 0.8s infinite;
      vertical-align: text-bottom;
    }
    @keyframes blink {
      0%, 50% { opacity: 1; }
      51%, 100% { opacity: 0; }
    }

    /* Thinking indicator */
    .thinking {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 0;
      color: var(--vscode-descriptionForeground);
      font-style: italic;
      font-size: 12px;
    }
    .thinking-dots span {
      animation: dot 1.4s infinite;
      opacity: 0;
    }
    .thinking-dots span:nth-child(2) { animation-delay: 0.2s; }
    .thinking-dots span:nth-child(3) { animation-delay: 0.4s; }
    @keyframes dot {
      0%, 60% { opacity: 0; }
      30% { opacity: 1; }
    }

    /* Input area */
    .input-area {
      border-top: 1px solid var(--vscode-panel-border);
      padding: 12px;
      flex-shrink: 0;
    }
    .input-wrapper {
      display: flex;
      gap: 8px;
      align-items: flex-end;
    }
    textarea {
      flex: 1;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border);
      border-radius: 6px;
      padding: 8px 12px;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      resize: none;
      min-height: 38px;
      max-height: 150px;
      outline: none;
    }
    textarea:focus {
      border-color: var(--vscode-focusBorder);
    }
    textarea::placeholder {
      color: var(--vscode-input-placeholderForeground);
    }
    button.send-btn {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      border-radius: 6px;
      padding: 8px 14px;
      cursor: pointer;
      font-size: 14px;
      flex-shrink: 0;
      height: 38px;
    }
    button.send-btn:hover {
      background: var(--vscode-button-hoverBackground);
    }
    button.send-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    button.send-btn.stop {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    .stopped-note {
      font-size: 11px;
      font-style: italic;
      color: var(--vscode-descriptionForeground);
      margin-top: 4px;
    }

    /* Welcome screen */
    .welcome {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100%;
      text-align: center;
      padding: 24px;
      opacity: 0.7;
    }
    .welcome h2 {
      font-size: 18px;
      margin-bottom: 8px;
    }
    .welcome p {
      font-size: 13px;
      margin-bottom: 16px;
      line-height: 1.5;
    }
    .welcome .shortcuts {
      font-size: 11px;
      opacity: 0.6;
    }

    /* Error state */
    .error-msg {
      background: var(--vscode-inputValidation-errorBackground);
      border: 1px solid var(--vscode-inputValidation-errorBorder);
      border-radius: 6px;
      padding: 8px 12px;
      font-size: 12px;
      margin-top: 8px;
    }
  </style>
</head>
<body>
  <div class="header">
    <h3>Groot AI</h3>
    <button class="status-dot unknown" id="statusDot" title="Server status unknown. Click to check." aria-label="Server status unknown. Click to check."></button>
  </div>

  <div class="messages" id="messages">
    <div class="welcome" id="welcome">
      <h2>Groot AI</h2>
      <p>Your self-hosted AI coding assistant.<br>Ask me to write, explain, refactor, or debug code.</p>
      <div class="shortcuts">Enter to send &bull; Shift+Enter for a new line &bull; Cmd/Ctrl+Shift+G toggles inline completions</div>
    </div>
  </div>

  <div class="input-area">
    <div class="input-wrapper">
      <textarea
        id="input"
        placeholder="Ask Groot anything..."
        rows="1"
      ></textarea>
      <button class="send-btn" id="sendBtn" title="Send (Enter)" aria-label="Send">&#9654;</button>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const messagesEl = document.getElementById('messages');
    const welcomeEl = document.getElementById('welcome');
    const inputEl = document.getElementById('input');
    const sendBtn = document.getElementById('sendBtn');
    const statusDot = document.getElementById('statusDot');

    let isStreaming = false;
    let currentResponseEl = null;
    let currentResponseText = '';
    let codeCounter = 0;

    // Auto-resize textarea
    inputEl.addEventListener('input', () => {
      inputEl.style.height = 'auto';
      inputEl.style.height = Math.min(inputEl.scrollHeight, 150) + 'px';
    });

    // Send on Enter (Shift+Enter for newline)
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });

    sendBtn.addEventListener('click', () => {
      if (isStreaming) {
        vscode.postMessage({ type: 'stopGeneration' });
      } else {
        sendMessage();
      }
    });

    function setStreaming(streaming) {
      isStreaming = streaming;
      sendBtn.classList.toggle('stop', streaming);
      sendBtn.innerHTML = streaming ? '&#9632;' : '&#9654;';
      sendBtn.title = streaming ? 'Stop generating' : 'Send (Enter)';
      sendBtn.setAttribute('aria-label', streaming ? 'Stop generating' : 'Send');
    }

    function sendMessage() {
      const text = inputEl.value.trim();
      if (!text || isStreaming) return;

      welcomeEl.style.display = 'none';
      addMessage('user', text);
      inputEl.value = '';
      inputEl.style.height = 'auto';

      vscode.postMessage({ type: 'sendMessage', text });
    }

    function addMessage(role, content) {
      const div = document.createElement('div');
      div.className = 'message ' + role;
      div.innerHTML =
        '<div class="message-role">' + (role === 'user' ? 'You' : 'Groot') + '</div>' +
        '<div class="message-content">' + renderContent(content) + '</div>';
      messagesEl.appendChild(div);
      scrollToBottom();
      return div;
    }

    function renderContent(text) {
      return escapeHtml(text).replace(/\\n/g, '<br>');
    }

    /**
     * Render markdown-style content with code block support.
     * Detects \`\`\`lang ... \`\`\` blocks and wraps them with
     * copy/insert buttons.
     */
    function renderFinalContent(text) {
      const codeBlockRegex = /\`\`\`(\\w*)\\n([\\s\\S]*?)\`\`\`/g;
      let result = '';
      let lastIndex = 0;

      let match;
      while ((match = codeBlockRegex.exec(text)) !== null) {
        // Add text before code block
        const before = text.slice(lastIndex, match.index);
        result += escapeHtml(before).replace(/\\n/g, '<br>');

        const lang = match[1] || 'text';
        const code = match[2];
        const escapedCode = escapeHtml(code);
        const codeId = 'code-' + (++codeCounter);

        // No inline onclick: the CSP blocks it. The delegated click
        // listener below reads data-action and data-target instead.
        result += '<div class="code-block-wrapper">' +
          '<div class="code-block-header">' +
            '<span>' + escapeHtml(lang) + '</span>' +
            '<div class="code-block-actions">' +
              '<button data-action="copyCode" data-target="' + codeId + '">Copy</button>' +
              '<button data-action="insertCode" data-target="' + codeId + '" title="Insert at the cursor, or replace the selection">Insert</button>' +
            '</div>' +
          '</div>' +
          '<pre class="code-block" id="' + codeId + '">' + escapedCode + '</pre>' +
        '</div>';

        lastIndex = match.index + match[0].length;
      }

      // Add remaining text
      result += escapeHtml(text.slice(lastIndex)).replace(/\\n/g, '<br>');
      return result;
    }

    function escapeHtml(str) {
      return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function scrollToBottom() {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    // Handle messages from the extension
    window.addEventListener('message', (event) => {
      const msg = event.data;

      switch (msg.type) {
        case 'userMessage':
          welcomeEl.style.display = 'none';
          addMessage('user', msg.text);
          break;

        case 'responseStart':
          setStreaming(true);
          currentResponseText = '';
          const div = document.createElement('div');
          div.className = 'message assistant';
          div.innerHTML =
            '<div class="message-role">Groot</div>' +
            '<div class="message-content"><span class="cursor"></span></div>';
          messagesEl.appendChild(div);
          currentResponseEl = div.querySelector('.message-content');
          scrollToBottom();
          break;

        case 'responseToken':
          if (currentResponseEl) {
            currentResponseText += msg.token;
            // Show raw streaming text with cursor
            currentResponseEl.innerHTML =
              escapeHtml(currentResponseText).replace(/\\n/g, '<br>') +
              '<span class="cursor"></span>';
            scrollToBottom();
          }
          break;

        case 'responseEnd':
          setStreaming(false);
          if (currentResponseEl) {
            // Re-render with proper code block formatting
            currentResponseEl.innerHTML = renderFinalContent(currentResponseText) +
              (msg.cancelled ? '<div class="stopped-note">Stopped</div>' : '');
          }
          currentResponseEl = null;
          inputEl.focus();
          break;

        case 'responseError':
          setStreaming(false);
          if (currentResponseEl) {
            currentResponseEl.innerHTML =
              '<div class="error-msg">Error: ' + escapeHtml(msg.error) +
              '<br><br>Make sure your inference server is running and the URL is correct in settings.</div>';
          }
          currentResponseEl = null;
          inputEl.focus();
          break;

        case 'clearChat':
          messagesEl.innerHTML = '';
          messagesEl.appendChild(welcomeEl);
          welcomeEl.style.display = 'flex';
          break;

        case 'serverStatus': {
          const labels = {
            online: 'Server online',
            offline: 'Server stopped',
            starting: 'Server starting',
            stopping: 'Server stopping',
            error: 'Server problem',
            unknown: 'Server status unknown',
          };
          const status = Object.prototype.hasOwnProperty.call(labels, msg.status) ? msg.status : 'unknown';
          statusDot.className = 'status-dot ' + status;
          statusDot.title = labels[status] + '. Click to check.';
          statusDot.setAttribute('aria-label', statusDot.title);
          break;
        }
      }
    });

    // Code block actions: one delegated listener for every Copy/Insert button.
    messagesEl.addEventListener('click', (event) => {
      const button = event.target instanceof Element ? event.target.closest('button[data-action]') : null;
      if (!button) {
        return;
      }
      const action = button.getAttribute('data-action');
      const el = document.getElementById(button.getAttribute('data-target') || '');
      if (!el || (action !== 'copyCode' && action !== 'insertCode')) {
        return;
      }
      vscode.postMessage({ type: action, code: el.textContent });
    });

    // The status dot asks the extension to check the server again.
    statusDot.addEventListener('click', () => vscode.postMessage({ type: 'refreshStatus' }));

    // Focus input on load
    inputEl.focus();
  </script>
</body>
</html>`;
  }
}

function getNonce(): string {
  return crypto.randomBytes(16).toString('base64');
}
