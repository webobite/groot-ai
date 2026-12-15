import * as vscode from 'vscode';

/**
 * Keeps the vLLM API key in VS Code's SecretStorage (the OS keychain)
 * instead of settings.json, so it isn't stored in plain text, doesn't travel
 * with Settings Sync, and can't be read or overridden by a workspace.
 */
export class ApiKeyStore implements vscode.Disposable {
  static readonly secretKey = 'groot-ai.apiKey';

  private cached: string | undefined;
  private readonly subscription: vscode.Disposable;

  constructor(private readonly secrets: vscode.SecretStorage) {
    this.subscription = secrets.onDidChange((e) => {
      if (e.key === ApiKeyStore.secretKey) {
        this.cached = undefined;
      }
    });
  }

  async get(): Promise<string> {
    if (this.cached === undefined) {
      this.cached = (await this.secrets.get(ApiKeyStore.secretKey)) ?? '';
    }
    return this.cached;
  }

  async set(value: string): Promise<void> {
    await this.secrets.store(ApiKeyStore.secretKey, value);
    this.cached = value;
  }

  async clear(): Promise<void> {
    await this.secrets.delete(ApiKeyStore.secretKey);
    this.cached = '';
  }

  /**
   * Earlier versions read the key from the groot-ai.apiKey setting. Move a
   * key found in user settings into SecretStorage and remove it from
   * settings.json. Workspace values are never used.
   */
  async migrateFromSettings(): Promise<void> {
    const config = vscode.workspace.getConfiguration('groot-ai');
    const inspected = config.inspect<string>('apiKey');
    const legacy = inspected?.globalValue;

    if (legacy && !(await this.secrets.get(ApiKeyStore.secretKey))) {
      await this.set(legacy);
    }
    if (legacy !== undefined) {
      await config.update('apiKey', undefined, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(
        'Groot AI: your API key was moved from settings.json to secure storage.'
      );
    }
  }

  dispose(): void {
    this.subscription.dispose();
  }
}

/** Prompt for the API key and store it securely. */
export async function promptForApiKey(store: ApiKeyStore): Promise<void> {
  const value = await vscode.window.showInputBox({
    title: 'Groot AI: Set API Key',
    prompt: 'Paste the API key from Secret Manager (gcloud secrets versions access latest --secret=groot-api-key)',
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim().length === 0 ? 'The API key cannot be empty' : undefined),
  });
  if (value === undefined) {
    return;
  }
  await store.set(value.trim());
  void vscode.window.showInformationMessage('Groot AI: API key saved to secure storage.');
}
