import { defineConfig } from 'vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crx } from '@crxjs/vite-plugin';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { paraglideVitePlugin } from '@inlang/paraglide-js';
import manifest from './manifest.config';
import { BUILD_STAMP } from './build-stamp';

const rootDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
	define: {
		// compile-time constant injected into the runtime (see src/content/inject.ts)
		__BUILD_STAMP__: JSON.stringify(BUILD_STAMP),
	},
	plugins: [
		paraglideVitePlugin({
			project: './project.inlang',
			outdir: './src/paraglide',
			// Locale is always passed explicitly (config.locale) at every call site,
			// so Paraglide's own detection never runs — baseLocale is a safe stub.
			strategy: ['baseLocale'],
		}),
		crx({
			manifest,
			contentScripts: {
				// Build the MAIN-world driver as a self-contained IIFE: no dynamic
				// import() loader, immune to host-page script-src CSP (play.xbox.com)
				// and relative URL resolution, and patches navigator.getGamepads
				// synchronously at document_start before page scripts run.
				standaloneFiles: ['src/content/inject.ts'],
			},
		}),
		svelte(),
		tailwindcss(),
	],
	build: {
		outDir: 'dist',
		emptyOutDir: true,
		// chrome.action.setIcon needs real files: never inline toolbar icons as data URIs.
		assetsInlineLimit: (file) => (/[\\/]icons[\\/]/.test(file) ? false : undefined),
		rollupOptions: {
			// The what's-new page is NOT manifest-referenced (the SW opens it via
			// chrome.tabs.create), so crxjs won't discover it. Register it as an
			// explicit input; crxjs merges its own manifest-derived inputs with this.
			input: {
				whatsnew: resolve(rootDir, 'src/whatsnew/index.html'),
			},
		},
	},
});
