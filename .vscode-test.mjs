import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
	// Unit tests (out/test/unit) run with `pnpm run test:unit` under plain Node.
	files: 'out/test/integration/**/*.test.js',
	mocha: {
		timeout: 20000,
	},
});
