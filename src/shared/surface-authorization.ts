// One source of truth for every page where content scripts may run and relay.
// Keep manifest patterns and worker authorization together: a page accepted by
// one must be accepted by the other.

export const CONTENT_SCRIPT_MATCHES: string[] = [
	'https://www.xbox.com/*/play*',
	'https://www.xbox.com/play*',
	'https://play.xbox.com/*',
	'https://www.gamepad-tester.com/*',
	'https://gamepad-tester.com/*',
	'https://hardwaretester.com/gamepad*',
];

export const WEB_ACCESSIBLE_RESOURCE_MATCHES: string[] = [
	'https://www.xbox.com/*',
	'https://play.xbox.com/*',
	'https://www.gamepad-tester.com/*',
	'https://gamepad-tester.com/*',
	'https://hardwaretester.com/*',
];

/** Anchored Chrome path wildcard matcher. `*` spans path separators. */
function matchesChromePath(path: string, pattern: string): boolean {
	const parts = pattern.split('*');
	if (!path.startsWith(parts[0])) return false;
	let cursor = parts[0].length;
	for (let index = 1; index < parts.length - 1; index++) {
		const next = path.indexOf(parts[index], cursor);
		if (next === -1) return false;
		cursor = next + parts[index].length;
	}
	const suffix = parts.at(-1) ?? '';
	return suffix === '' || (path.endsWith(suffix) && path.length - suffix.length >= cursor);
}

/**
 * Chrome match-pattern predicate for the subset accepted by content_scripts.
 * `*` in a pattern path matches every character, including `/`; do not use a
 * segment glob here or `/en-US/x/y/play` would diverge from the manifest.
 */
export function matchesChromeMatchPattern(url: URL, pattern: string): boolean {
	if (pattern === '<all_urls>') return ['http:', 'https:', 'file:', 'ftp:'].includes(url.protocol);
	const parts = /^(\*|http|https|file|ftp):\/\/([^/]+)(\/.*)$/.exec(pattern);
	if (!parts) return false;
	const [, scheme, hostPattern, pathPattern] = parts;
	const schemeMatches =
		scheme === '*'
			? url.protocol === 'http:' || url.protocol === 'https:'
			: url.protocol === `${scheme}:`;
	if (!schemeMatches) return false;
	if (scheme === 'file') return matchesChromePath(url.pathname, pathPattern);

	const host = url.hostname.toLowerCase();
	const expectedHost = hostPattern.toLowerCase();
	const hostMatches =
		expectedHost === '*' ||
		host === expectedHost ||
		(expectedHost.startsWith('*.') &&
			(host === expectedHost.slice(2) || host.endsWith(expectedHost.slice(1))));
	return hostMatches && matchesChromePath(url.pathname, pathPattern);
}

/** Derive worker authorization from exact source shared with manifest.config.ts. */
export function isDeclaredContentSurface(url: URL): boolean {
	return CONTENT_SCRIPT_MATCHES.some((pattern) => matchesChromeMatchPattern(url, pattern));
}
