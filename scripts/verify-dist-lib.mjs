import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, extname, matchesGlob, relative, resolve, sep } from 'node:path';
import { init, parse as parseModule } from 'es-module-lexer';
import { parse as parseHtml } from 'parse5';

const MSG_TOKEN = /__MSG_([A-Za-z0-9_]+)__/g;
const LOCAL_SCHEME = /^(?:[a-z][a-z\d+.-]*:|\/\/|data:|#)/i;
const CSS_REFERENCE =
	/@import\s+(?:url\(\s*)?(?:["']([^"']+)["']|([^\s)'";]+))\s*\)?|url\(\s*(?:["']([^"']+)["']|([^\s)'";]+))\s*\)/gi;

function message(error) {
	return error instanceof Error ? error.message : String(error);
}

function isPathInside(root, path) {
	const rel = relative(root, path);
	return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith('..'));
}

/** Chrome resource patterns use POSIX paths and Node's anchored glob semantics. */
export function matchesArtifactGlob(path, pattern) {
	return !path.includes('\\') && !pattern.includes('\\') && matchesGlob(path, pattern);
}

/** Empty, hash, data, protocol, and protocol-relative refs do not resolve into dist. */
export function isExternalReference(value) {
	return typeof value !== 'string' || value.trim() === '' || LOCAL_SCHEME.test(value.trim());
}

/** Resolve only a lexical local artifact path; reject platform-ambiguous separators and traversal. */
export function localArtifactPath(value, fromPath, distPath) {
	if (isExternalReference(value)) return null;
	const clean = value.trim().split(/[?#]/, 1)[0];
	if (!clean) return null;
	if (clean.includes('\\')) throw new Error(`uses backslash path separator: ${value}`);
	const candidate = clean.startsWith('/')
		? resolve(distPath, `.${clean}`)
		: resolve(dirname(fromPath), clean);
	if (!isPathInside(distPath, candidate)) throw new Error(`escapes dist/: ${value}`);
	return candidate;
}

/** Accept only regular, non-symlink files whose final realpath is still in dist. */
export function assertRegularArtifactFile(path, distPath) {
	let stat;
	try {
		stat = lstatSync(path);
	} catch {
		throw new Error(`missing: ${relative(distPath, path) || '.'}`);
	}
	if (stat.isSymbolicLink()) throw new Error(`must not be a symlink: ${relative(distPath, path)}`);
	if (!stat.isFile()) throw new Error(`must be a regular file: ${relative(distPath, path) || '.'}`);
	const real = realpathSync(path);
	const rootReal = realpathSync(distPath);
	if (!isPathInside(rootReal, real))
		throw new Error(`realpath escapes dist/: ${relative(distPath, path)}`);
	return real;
}

/** Enumerate regular files and report every symlink beneath a dist directory. */
export function regularFilesUnder(directory, symlinks = []) {
	const files = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = resolve(directory, entry.name);
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) {
			symlinks.push(path);
			continue;
		}
		if (stat.isDirectory()) files.push(...regularFilesUnder(path, symlinks));
		else if (stat.isFile()) files.push(path);
	}
	return files;
}

function walkHtml(node, visit) {
	if ('tagName' in node && Array.isArray(node.attrs)) visit(node);
	for (const child of node.childNodes ?? []) walkHtml(child, visit);
}

function attribute(node, name) {
	return node.attrs.find((attr) => attr.name === name)?.value;
}

function srcsetCandidates(value) {
	const candidates = [];
	let index = 0;
	while (index < value.length) {
		while (index < value.length && /[\s,]/.test(value[index])) index++;
		const start = index;
		const dataUrl = value.slice(start).startsWith('data:');
		while (index < value.length && !/\s/.test(value[index])) {
			if (value[index] === ',' && !dataUrl) break;
			index++;
		}
		const candidate = value.slice(start, index).replace(/,+$/, '');
		if (candidate) candidates.push(candidate);
		while (index < value.length && value[index] !== ',') index++;
		if (value[index] === ',') index++;
	}
	return candidates;
}

function dynamicImportSpecifier(entry, source) {
	if (entry.n) return { value: entry.n, rootRelative: false };
	if (entry.d < 0) return null;
	const expression = source.slice(entry.s, entry.e).trim();
	const chromeResource = /^chrome\.runtime\.getURL\(\s*(['"])([^'"]+)\1\s*\)$/.exec(expression);
	return chromeResource ? { value: chromeResource[2], rootRelative: true } : null;
}

function artifactKind(path) {
	const extension = extname(path).toLowerCase();
	if (extension === '.html' || extension === '.htm') return 'html';
	if (extension === '.css') return 'css';
	if (['.js', '.mjs', '.cjs'].includes(extension)) return 'js';
	return 'file';
}

function readJson(path, label, fail) {
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch (error) {
		fail(`${label} is not valid JSON: ${message(error)}`);
		return null;
	}
}

function manifestMessageKeys(manifest) {
	const found = new Set();
	const source = JSON.stringify(manifest);
	for (const token of source.matchAll(MSG_TOKEN)) found.add(token[1]);
	return [...found].sort();
}

/** Validate manifest roots, transitive JS/CSS/HTML references, and built locale tokens. */
export async function verifyDist(distPath) {
	const errors = [];
	const fail = (text) => errors.push(text);
	let allRegularFiles = [];

	const seen = new Set();
	const cssSeen = new Set();
	const jsSeen = new Set();
	const htmlSeen = new Set();
	const mainWorldJs = new Set();
	const visit = (path, label) => {
		try {
			assertRegularArtifactFile(path, distPath);
		} catch (error) {
			fail(`${label} ${message(error)}`);
			return;
		}
		const key = resolve(path);
		if (seen.has(key)) return;
		seen.add(key);
		if (artifactKind(path) === 'html') visitHtml(path);
		else if (artifactKind(path) === 'css') visitCss(path);
		else if (artifactKind(path) === 'js') visitJs(path);
	};
	const visitReference = (value, fromPath, label) => {
		try {
			const target = localArtifactPath(value, fromPath, distPath);
			if (target) visit(target, `${label} (${value})`);
		} catch (error) {
			fail(`${label} ${message(error)}`);
		}
	};
	const visitCss = (path) => {
		if (cssSeen.has(path)) return;
		cssSeen.add(path);
		const css = readFileSync(path, 'utf8');
		for (const match of css.matchAll(CSS_REFERENCE)) {
			const value = match[1] ?? match[2] ?? match[3] ?? match[4];
			if (value) visitReference(value, path, `CSS reference in ${relative(distPath, path)}`);
		}
	};
	const visitJs = (path) => {
		if (jsSeen.has(path)) return;
		jsSeen.add(path);
		try {
			const source = readFileSync(path, 'utf8');
			const [imports] = parseModule(source);
			if (mainWorldJs.has(resolve(path)) && imports.length > 0) {
				fail(
					`MAIN-world content script ${relative(distPath, path)} must be a self-contained bundle with no static or dynamic imports`,
				);
			}
			for (const entry of imports) {
				const specifier = dynamicImportSpecifier(entry, source);
				if (entry.d >= 0 && !specifier) {
					fail(
						`JS dynamic import in ${relative(distPath, path)} must use a string literal or chrome.runtime.getURL() literal`,
					);
				} else if (specifier) {
					visitReference(
						specifier.rootRelative ? `/${specifier.value}` : specifier.value,
						path,
						`JS import in ${relative(distPath, path)}`,
					);
				}
			}
		} catch (error) {
			fail(`cannot parse JS ${relative(distPath, path)}: ${message(error)}`);
		}
	};
	const visitHtml = (path) => {
		if (htmlSeen.has(path)) return;
		htmlSeen.add(path);
		try {
			const document = parseHtml(readFileSync(path, 'utf8'));
			walkHtml(document, (node) => {
				const references =
					{
						script: ['src'],
						link: ['href'],
						img: ['src', 'srcset'],
						iframe: ['src'],
						source: ['src', 'srcset'],
						video: ['src', 'poster'],
						audio: ['src'],
						track: ['src'],
						object: ['data'],
						embed: ['src'],
						input: ['src'],
					}[node.tagName] ?? [];
				for (const name of references) {
					const value = attribute(node, name);
					if (!value) continue;
					if (name === 'srcset') {
						for (const candidate of srcsetCandidates(value)) {
							visitReference(
								candidate,
								path,
								`HTML ${node.tagName}[srcset] in ${relative(distPath, path)}`,
							);
						}
					} else {
						visitReference(
							value,
							path,
							`HTML ${node.tagName}[${name}] in ${relative(distPath, path)}`,
						);
					}
				}
			});
		} catch (error) {
			fail(`cannot parse HTML ${relative(distPath, path)}: ${message(error)}`);
		}
	};

	let manifest = null;
	try {
		const rootStat = lstatSync(distPath);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
			throw new Error('must be a non-symlink directory');
		realpathSync(distPath);
	} catch (error) {
		return { errors: [`dist/ ${message(error)}`] };
	}

	const symlinks = [];
	allRegularFiles = regularFilesUnder(distPath, symlinks);
	for (const symlink of symlinks) fail(`dist contains symlink: ${relative(distPath, symlink)}`);

	await init;
	const manifestPath = resolve(distPath, 'manifest.json');
	try {
		assertRegularArtifactFile(manifestPath, distPath);
		manifest = readJson(manifestPath, 'dist/manifest.json', fail);
	} catch (error) {
		fail(`dist/manifest.json ${message(error)}`);
	}

	if (manifest) {
		const manifestRefs = [];
		if (typeof manifest.background?.service_worker === 'string') {
			manifestRefs.push(['background service worker', manifest.background.service_worker]);
		} else fail('manifest.background.service_worker missing');
		for (const [index, script] of (manifest.content_scripts ?? []).entries()) {
			for (const js of script.js ?? []) {
				manifestRefs.push([`content script ${index} JS`, js]);
				if (script.world === 'MAIN') {
					try {
						const target = localArtifactPath(js, manifestPath, distPath);
						if (target) mainWorldJs.add(resolve(target));
					} catch {
						// Invalid paths are reported below by visitReference.
					}
				}
			}
			for (const css of script.css ?? []) manifestRefs.push([`content script ${index} CSS`, css]);
		}
		if ((manifest.content_scripts ?? []).length === 0) fail('manifest.content_scripts missing');
		for (const [label, value] of [
			['popup page', manifest.action?.default_popup],
			['options page', manifest.options_ui?.page],
		]) {
			if (typeof value === 'string') manifestRefs.push([label, value]);
			else fail(`${label} missing`);
		}
		for (const [size, icon] of Object.entries(manifest.icons ?? {})) {
			manifestRefs.push([`manifest icon ${size}`, icon]);
		}
		for (const [size, icon] of Object.entries(manifest.action?.default_icon ?? {})) {
			manifestRefs.push([`action icon ${size}`, icon]);
		}
		for (const [label, value] of manifestRefs) visitReference(value, manifestPath, label);

		for (const [index, group] of (manifest.web_accessible_resources ?? []).entries()) {
			for (const resource of group.resources ?? []) {
				if (typeof resource !== 'string') {
					fail(`web resource ${index} is not a string`);
					continue;
				}
				if (resource.includes('*')) {
					if (resource.includes('\\') || resource.includes('..')) {
						fail(`web resource ${index} has unsafe glob: ${resource}`);
						continue;
					}
					const matches = allRegularFiles.filter((file) =>
						matchesArtifactGlob(relative(distPath, file).split(sep).join('/'), resource),
					);
					if (matches.length === 0) fail(`web resource ${index} glob has no matches: ${resource}`);
					for (const match of matches) visit(match, `web resource ${index} glob (${resource})`);
				} else visitReference(resource, manifestPath, `web resource ${index}`);
			}
		}
	}

	for (const html of allRegularFiles.filter((path) => /\.html?$/i.test(path))) {
		visitHtml(html);
	}

	const localesDir = resolve(distPath, '_locales');
	if (!manifest?.default_locale || typeof manifest.default_locale !== 'string') {
		fail('manifest.default_locale missing');
	}
	let locales = [];
	try {
		const localeDirStat = lstatSync(localesDir);
		if (localeDirStat.isSymbolicLink() || !localeDirStat.isDirectory())
			throw new Error('must be a non-symlink directory');
		locales = readdirSync(localesDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
			.map((entry) => entry.name)
			.sort();
	} catch (error) {
		fail(`_locales ${message(error)}`);
	}
	if (manifest?.default_locale && !locales.includes(manifest.default_locale)) {
		fail(`default locale directory missing: ${manifest.default_locale}`);
	}
	const localeKeys = manifest ? manifestMessageKeys(manifest) : [];
	for (const locale of locales) {
		const catalogPath = resolve(localesDir, locale, 'messages.json');
		try {
			assertRegularArtifactFile(catalogPath, distPath);
			const catalog = readJson(catalogPath, `locale ${locale}/messages.json`, fail);
			for (const key of localeKeys) {
				if (typeof catalog?.[key]?.message !== 'string' || catalog[key].message.length === 0) {
					fail(`locale ${locale} missing non-empty ${key}.message`);
				}
			}
		} catch (error) {
			fail(`locale ${locale}/messages.json ${message(error)}`);
		}
	}

	return { errors };
}
