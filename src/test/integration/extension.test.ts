import * as assert from 'assert';
import * as vscode from 'vscode';

const EXTENSION_ID = 'webobite.groot-ai';

suite('Groot AI extension', () => {
	suiteSetup(async () => {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(extension, `${EXTENSION_ID} should be installed in the test host`);
		await extension.activate();
	});

	test('registers its commands', async () => {
		const commands = await vscode.commands.getCommands(true);
		for (const id of [
			'groot-ai.newChat',
			'groot-ai.explainCode',
			'groot-ai.startServer',
			'groot-ai.stopServer',
			'groot-ai.serverStatus',
			'groot-ai.setApiKey',
			'groot-ai.clearApiKey',
			'groot-ai.toggleInlineCompletion',
			'groot-ai.fixErrors',
			'groot-ai.askAboutFile',
			'groot-ai.showLogs',
		]) {
			assert.ok(commands.includes(id), `missing command ${id}`);
		}
	});

	test('server and cluster settings cannot be set by a workspace', () => {
		const extension = vscode.extensions.getExtension(EXTENSION_ID)!;
		const properties = extension.packageJSON.contributes.configuration.properties as Record<string, { scope?: string }>;
		for (const key of [
			'groot-ai.serverUrl',
			'groot-ai.apiKey',
			'groot-ai.gke.projectId',
			'groot-ai.gke.clusterName',
			'groot-ai.gke.zone',
			'groot-ai.gke.deploymentName',
			'groot-ai.gke.namespace',
		]) {
			assert.strictEqual(properties[key].scope, 'machine', `${key} should be machine-scoped`);
		}
	});

	test('the inline toggle flips the setting', async () => {
		const config = () => vscode.workspace.getConfiguration('groot-ai');
		const before = config().get<boolean>('inlineCompletionsEnabled', true);
		await vscode.commands.executeCommand('groot-ai.toggleInlineCompletion');
		assert.strictEqual(config().get<boolean>('inlineCompletionsEnabled'), !before);
		await vscode.commands.executeCommand('groot-ai.toggleInlineCompletion');
		assert.strictEqual(config().get<boolean>('inlineCompletionsEnabled'), before);
	});
});
