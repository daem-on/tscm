import { tscmPlugin } from 'rolldown-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
	devtools: true,
	plugins: [
		tscmPlugin(),
	],
});
