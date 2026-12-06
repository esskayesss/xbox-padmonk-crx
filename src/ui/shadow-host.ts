// Pure DOM host helpers for Shadow-DOM UI surfaces (HUD, BindsOverlay, Toast).
// Kept free of Svelte/CSS imports so unit tests can exercise fullscreen
// reparenting and composedPath click-safety directly in Node.

/** Attribute used to identify our shadow hosts in composedPath. */
export const HOST_ATTR = 'data-padmonk';
export const HUD_HOST_VALUE = 'hud';
export const OVERLAY_HOST_VALUE = 'overlay';
export const TOAST_HOST_VALUE = 'toast';
export const HUD_HOST_SELECTOR = `[${HOST_ATTR}="${HUD_HOST_VALUE}"]`;
export const OVERLAY_HOST_SELECTOR = `[${HOST_ATTR}="${OVERLAY_HOST_VALUE}"]`;
export const TOAST_HOST_SELECTOR = `[${HOST_ATTR}="${TOAST_HOST_VALUE}"]`;

/** Local/system font stack with zero external CDN requests. */
export const SHADOW_FONT_FAMILY = `"Bahnschrift", "DIN Alternate", system-ui, sans-serif`;

export type FullscreenDoc = {
	fullscreenElement: Element | null;
	webkitFullscreenElement?: Element | null;
	body: HTMLElement | null;
	documentElement: HTMLElement | null;
	addEventListener?: Document['addEventListener'];
	removeEventListener?: Document['removeEventListener'];
};

/**
 * True when an event originated inside one of our shadow hosts. Used (via
 * composedPath) to skip pointer-lock / game-bind for HUD/overlay/toast clicks.
 */
export function isPadm0nkUiEvent(e: Event): boolean {
	const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
	for (const node of path) {
		if (typeof node !== 'object' || node === null) continue;
		const matches = (node as { matches?: unknown }).matches;
		if (typeof matches !== 'function') continue;
		const el = node as Element;
		if (
			el.matches(HUD_HOST_SELECTOR) ||
			el.matches(OVERLAY_HOST_SELECTOR) ||
			el.matches(TOAST_HOST_SELECTOR)
		) {
			return true;
		}
	}
	return false;
}

// Replaced/void elements do not render arbitrary child DOM nodes even if
// appendChild() succeeds, so skip them as fullscreen shadow-host containers.
const NON_CONTAINER_FULLSCREEN_TAGS = new Set([
	'VIDEO',
	'AUDIO',
	'CANVAS',
	'IMG',
	'IFRAME',
	'EMBED',
	'OBJECT',
	'SVG',
]);

/**
 * Resolve the current host container: active container fullscreen element first,
 * falling back to body/documentElement if fullscreen is on a replaced element.
 */
export function resolveHostContainer(doc: FullscreenDoc): Element | null {
	const fs = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
	if (fs && !NON_CONTAINER_FULLSCREEN_TAGS.has((fs.tagName ?? '').toUpperCase())) {
		return fs;
	}
	return doc.body ?? doc.documentElement ?? null;
}

/**
 * Mount a shadow host into the active fullscreen element (or body/root) and
 * keep it reparented across `fullscreenchange` / `webkitfullscreenchange`.
 * Returns a teardown callback that stops listening.
 */
export function attachFullscreenReparenting(
	host: HTMLElement,
	doc: FullscreenDoc = document,
): () => void {
	let detached = false;

	const syncMount = (): void => {
		if (detached) return;
		const target = resolveHostContainer(doc);
		if (!target || target === host) return;
		if (typeof host.contains === 'function' && host.contains(target)) return;
		if (host.parentNode === target) return;
		try {
			target.appendChild(host);
		} catch {
			const fallback = doc.body ?? doc.documentElement;
			if (fallback && fallback !== host && host.parentNode !== fallback) {
				try {
					fallback.appendChild(host);
				} catch {
					/* ignore */
				}
			}
		}
	};

	syncMount();
	doc.addEventListener?.('fullscreenchange', syncMount);
	doc.addEventListener?.('webkitfullscreenchange', syncMount);

	return () => {
		if (detached) return;
		detached = true;
		doc.removeEventListener?.('fullscreenchange', syncMount);
		doc.removeEventListener?.('webkitfullscreenchange', syncMount);
	};
}
