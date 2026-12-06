import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	assertRegularArtifactFile,
	localArtifactPath,
	matchesArtifactGlob,
	verifyDist,
} from '../scripts/verify-dist-lib.mjs';

const fixtures = [];

afterEach(() => {
	for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

function write(root, file, contents = '') {
	const path = resolve(root, file);
	mkdirSync(resolve(path, '..'), { recursive: true });
	writeFileSync(path, contents);
}

function manifestOf(root) {
	try {
		return JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
	} catch {
		return null;
	}
}

function symlinkOrSkip(target, path, type) {
	try {
		symlinkSync(target, path, type);
		return true;
	} catch (error) {
		if (['EACCES', 'ENOSYS', 'EPERM'].includes(error.code)) return false;
		throw error;
	}
}

function fixture() {
	const root = mkdtempSync(resolve(tmpdir(), 'padmonk-verify-dist-'));
	fixtures.push(root);
	write(
		root,
		'manifest.json',
		JSON.stringify({
			manifest_version: 3,
			name: '__MSG_name__',
			description: '__MSG_description__',
			default_locale: 'en',
			background: { service_worker: 'background.js', type: 'module' },
			action: { default_popup: 'popup.html', default_icon: { 16: 'assets/icon.svg' } },
			options_ui: { page: 'options.html' },
			icons: { 16: 'assets/icon.svg' },
			content_scripts: [
				{ matches: ['https://example.test/*'], js: ['content.js'], css: ['styles/content.css'] },
			],
			web_accessible_resources: [
				{ resources: ['assets/*.svg'], matches: ['https://example.test/*'] },
			],
		}),
	);
	write(root, 'background.js', "import './chunks/static.js'; import('./chunks/dynamic.js');");
	write(root, 'content.js', "import './chunks/static.js';");
	write(root, 'chunks/static.js', "import '../styles/base.css';");
	write(root, 'chunks/dynamic.js', "export { value } from './deep.js';");
	write(root, 'chunks/deep.js', 'export const value = 1;');
	write(
		root,
		'styles/base.css',
		'@import "./nested.css"; .x{background:url("../assets/texture.svg")}',
	);
	write(root, 'styles/nested.css', '.y { color: green; }');
	write(root, 'styles/content.css', '.content { color: green; }');
	for (const asset of [
		'assets/icon.svg',
		'assets/texture.svg',
		'assets/img-1.svg',
		'assets/img-2.svg',
		'assets/source-1.svg',
		'assets/source-2.svg',
		'assets/frame.html',
		'assets/source.mp4',
		'assets/video.mp4',
		'assets/poster.svg',
		'assets/audio.mp3',
		'assets/captions.vtt',
		'assets/object.svg',
		'assets/embed.svg',
		'assets/input.svg',
	]) {
		write(root, asset, asset.endsWith('.html') ? '<title>frame</title>' : 'asset');
	}
	write(
		root,
		'popup.html',
		[
			'<link rel="stylesheet" href="styles/base.css">',
			'<script type="module" src="popup.js"></script>',
			'<img src="assets/icon.svg" srcset="assets/img-1.svg 1x, assets/img-2.svg 2x">',
			'<iframe src="assets/frame.html"></iframe>',
			'<picture><source src="assets/source.mp4" srcset="assets/source-1.svg 1x, assets/source-2.svg 2x"></picture>',
			'<video src="assets/video.mp4" poster="assets/poster.svg"></video>',
			'<audio src="assets/audio.mp3"></audio><track src="assets/captions.vtt">',
			'<object data="assets/object.svg"></object><embed src="assets/embed.svg"><input src="assets/input.svg">',
		].join(''),
	);
	write(root, 'popup.js', "import './chunks/static.js';");
	write(root, 'options.html', '<script type="module" src="options.js"></script>');
	write(root, 'options.js', "import('./chunks/dynamic.js');");
	write(
		root,
		'_locales/en/messages.json',
		JSON.stringify({ name: { message: 'Padmonk' }, description: { message: 'Desc' } }),
	);
	write(
		root,
		'_locales/fr/messages.json',
		JSON.stringify({ name: { message: 'Padmonk' }, description: { message: 'Description' } }),
	);
	return root;
}

describe('built artifact verifier', () => {
	it('walks static and dynamic JS imports plus HTML/CSS local references', async () => {
		const root = fixture();
		expect((await verifyDist(root)).errors).toEqual([]);
	});

	it('fails when a transitive dynamic chunk disappears', async () => {
		const root = fixture();
		unlinkSync(resolve(root, 'chunks/dynamic.js'));
		expect((await verifyDist(root)).errors.join('\n')).toContain('chunks/dynamic.js');
	});

	it('fails when a transitive CSS resource disappears', async () => {
		const root = fixture();
		unlinkSync(resolve(root, 'assets/texture.svg'));
		expect((await verifyDist(root)).errors.join('\n')).toContain('assets/texture.svg');
	});

	it('follows every supported HTML resource attribute and srcset candidate', async () => {
		for (const asset of [
			'assets/icon.svg',
			'assets/img-1.svg',
			'assets/img-2.svg',
			'assets/frame.html',
			'assets/source.mp4',
			'assets/source-1.svg',
			'assets/source-2.svg',
			'assets/video.mp4',
			'assets/poster.svg',
			'assets/audio.mp3',
			'assets/captions.vtt',
			'assets/object.svg',
			'assets/embed.svg',
			'assets/input.svg',
		]) {
			const root = fixture();
			unlinkSync(resolve(root, asset));
			expect((await verifyDist(root)).errors.join('\n'), asset).toContain(asset);
		}
	});

	it('requires content-script CSS and string-literal dynamic imports', async () => {
		const missingCssRoot = fixture();
		unlinkSync(resolve(missingCssRoot, 'styles/content.css'));
		expect((await verifyDist(missingCssRoot)).errors.join('\n')).toContain('content script 0 CSS');

		const dynamicRoot = fixture();
		write(dynamicRoot, 'popup.js', "const chunk = './chunks/static.js'; import(chunk);");
		expect((await verifyDist(dynamicRoot)).errors.join('\n')).toContain(
			'JS dynamic import in popup.js must use a string literal or chrome.runtime.getURL() literal',
		);

		const chromeLoaderRoot = fixture();
		write(chromeLoaderRoot, 'assets/chrome-loader.js', 'export const loader = true;');
		write(
			chromeLoaderRoot,
			'popup.js',
			'import(chrome.runtime.getURL("assets/chrome-loader.js"));',
		);
		expect((await verifyDist(chromeLoaderRoot)).errors).toEqual([]);
	});

	it('requires default_locale and every manifest __MSG_*__ key in every locale', async () => {
		const root = fixture();
		const manifest = manifestOf(root);
		expect(manifest).not.toBeNull();
		if (!manifest) return;
		delete manifest.default_locale;
		write(root, 'manifest.json', JSON.stringify(manifest));
		expect((await verifyDist(root)).errors.join('\n')).toContain('manifest.default_locale missing');

		const completeRoot = fixture();
		write(
			completeRoot,
			'_locales/fr/messages.json',
			JSON.stringify({ name: { message: 'Padmonk' } }),
		);
		expect((await verifyDist(completeRoot)).errors.join('\n')).toContain(
			'locale fr missing non-empty description.message',
		);
	});

	it('uses anchored Node glob semantics', () => {
		expect(matchesArtifactGlob('assets/icon.svg', 'assets/*.svg')).toBe(true);
		expect(matchesArtifactGlob('assets/icon.svg.bak', 'assets/*.svg')).toBe(false);
		expect(matchesArtifactGlob('assets/nested/icon.svg', 'assets/*.svg')).toBe(false);
		expect(matchesArtifactGlob('assets\\icon.svg', 'assets/*.svg')).toBe(false);
	});

	it('rejects traversal and backslash-separated local references', () => {
		const root = fixture();
		expect(() => localArtifactPath('../secret.js', resolve(root, 'popup.html'), root)).toThrow(
			'escapes dist/',
		);
		expect(() => localArtifactPath('assets\\icon.svg', resolve(root, 'popup.html'), root)).toThrow(
			'backslash path separator',
		);
	});

	it('accepts boundary paths still inside dist', async () => {
		const root = fixture();
		expect(localArtifactPath('/assets/icon.svg', resolve(root, 'popup.html'), root)).toBe(
			resolve(root, 'assets/icon.svg'),
		);
		expect(localArtifactPath('assets/../assets/icon.svg', resolve(root, 'popup.html'), root)).toBe(
			resolve(root, 'assets/icon.svg'),
		);
		const manifest = manifestOf(root);
		manifest.web_accessible_resources[0].resources = ['/assets/icon.svg'];
		write(root, 'manifest.json', JSON.stringify(manifest));
		expect((await verifyDist(root)).errors).toEqual([]);
	});

	it('rejects unsafe WAR globs and traversal', async () => {
		for (const resource of ['../assets/*.svg', 'assets\\*.svg']) {
			const root = fixture();
			const manifest = manifestOf(root);
			manifest.web_accessible_resources[0].resources = [resource];
			write(root, 'manifest.json', JSON.stringify(manifest));
			expect((await verifyDist(root)).errors.join('\n')).toContain(`unsafe glob: ${resource}`);
		}
	});

	it('rejects symlinks even when they name an existing file outside dist', () => {
		const root = fixture();
		const outside = mkdtempSync(resolve(tmpdir(), 'padmonk-verify-outside-'));
		fixtures.push(outside);
		write(outside, 'secret.svg', '<svg/>');
		const link = resolve(root, 'assets/escape.svg');
		if (!symlinkOrSkip(resolve(outside, 'secret.svg'), link, 'file')) return;
		expect(() => assertRegularArtifactFile(link, root)).toThrow('must not be a symlink');
	});

	it('fails direct, parent, locale, and WAR symlinks anywhere in dist', async () => {
		const outside = mkdtempSync(resolve(tmpdir(), 'padmonk-verify-outside-'));
		fixtures.push(outside);
		write(outside, 'file.svg', '<svg/>');
		write(
			outside,
			'messages.json',
			JSON.stringify({ name: { message: 'Padmonk' }, description: { message: 'Desc' } }),
		);
		write(outside, 'directory/file.svg', '<svg/>');

		const cases = [
			['direct-link.svg', 'file.svg', 'file'],
			['nested', 'directory', 'dir'],
			['_locales/fr', '.', 'dir'],
			['assets/war-link.svg', 'file.svg', 'file'],
		];
		for (const [path, target, type] of cases) {
			const root = fixture();
			if (path === '_locales/fr') {
				rmSync(resolve(root, path), { recursive: true, force: true });
				if (!symlinkOrSkip(outside, resolve(root, path), 'dir')) return;
			} else if (!symlinkOrSkip(resolve(outside, target), resolve(root, path), type)) {
				return;
			}
			expect((await verifyDist(root)).errors.join('\n'), path).toContain(
				`dist contains symlink: ${path}`,
			);
		}
	});

	it('accepts self-contained world MAIN content scripts and rejects static/dynamic imports', async () => {
		const validRoot = fixture();
		const manifest = manifestOf(validRoot);
		manifest.content_scripts.push({
			matches: ['https://example.test/*'],
			js: ['main-world.js'],
			world: 'MAIN',
		});
		write(validRoot, 'manifest.json', JSON.stringify(manifest));
		write(validRoot, 'main-world.js', '(function(){window.__padmonkInstalled=true;})();');
		expect((await verifyDist(validRoot)).errors).toEqual([]);

		for (const [label, source] of [
			['static', "import './chunks/static.js';"],
			['dynamic', "import('./chunks/dynamic.js');"],
		]) {
			const invalidRoot = fixture();
			const invalidManifest = manifestOf(invalidRoot);
			invalidManifest.content_scripts.push({
				matches: ['https://example.test/*'],
				js: ['main-world.js'],
				world: 'MAIN',
			});
			write(invalidRoot, 'manifest.json', JSON.stringify(invalidManifest));
			write(invalidRoot, 'main-world.js', source);
			expect((await verifyDist(invalidRoot)).errors.join('\n'), label).toContain(
				'MAIN-world content script main-world.js must be a self-contained bundle with no static or dynamic imports',
			);
		}
	});
});
