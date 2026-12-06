// URL/path helpers for Xbox Cloud Gaming surfaces.

import { prettifySlug } from '../core/labels';
import { playLocaleFromPathname } from '../core/game-locale';

/**
 * True on an active game stream route. Used only to fade the HUD during play,
 * not on dashboards or tester pages.
 */
export function isActiveGamePath(pathname: string): boolean {
	// Active stream only (HUD fade). Preview /products and /game-hub are not in-game.
	const segs = segments(pathname);
	const start = playLocaleFromPathname(pathname) ? 1 : 0;
	const unlocalized = `/${segs.slice(start).join('/')}${pathname.endsWith('/') ? '/' : ''}`;
	return (
		/\/play\/launch\//.test(pathname) ||
		/\/xbox\/cloud\/play\/launch\//.test(pathname) ||
		/^\/stream\//.test(unlocalized) ||
		/^\/remoteplay\//.test(unlocalized) ||
		/\/play\/remoteplay\//.test(pathname)
	);
}

/**
 * Microsoft Store "Big ID" (product id) shape: exactly 12 uppercase
 * alphanumerics with at least one digit, no hyphen (e.g. "9NCJSXWZTP88",
 * "C17GQF31D617"). Localized slugs are lowercase-hyphen and can't match, so this
 * is a safe discriminator across all Xbox surfaces (plan §2).
 */
export const PRODUCT_ID_RE = /^(?=[0-9A-Z]{12}$)(?=.*[0-9])[0-9A-Z]{12}$/;

const PRODUCT_ID_LENIENT_RE = /^(?=[0-9A-Za-z]{12}$)(?=.*[0-9])[0-9A-Za-z]{12}$/;

/** Normalize a path segment to canonical uppercase product id, or null. */
export function normalizeProductIdSegment(segment: string): string | null {
	const s = segment.trim();
	if (!PRODUCT_ID_LENIENT_RE.test(s)) return null;
	const upper = s.toUpperCase();
	return PRODUCT_ID_RE.test(upper) ? upper : null;
}

/** A game's permanent product id plus its (localized, label-only) slug. */
export interface GameRef {
	productId: string;
	slug: string;
}

const SAFE_SLUG_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._~-]*$/;

/** Preserve a localized slug path segment when URL-safe; otherwise omit. */
export function safeSlugFromPathSegment(segment: string | undefined): string {
	if (!segment || !segment.trim()) return '';
	const trimmed = segment.trim();
	if (PRODUCT_ID_LENIENT_RE.test(trimmed)) return '';
	return SAFE_SLUG_SEGMENT_RE.test(trimmed) ? trimmed : '';
}

function segments(pathname: string): string[] {
	return pathname.split('/').filter((s) => s.length > 0);
}

function refFromPlayPreviewPath(pathname: string): GameRef | null {
	const segs = segments(pathname);
	const start = playLocaleFromPathname(pathname) ? 1 : 0;
	const kind = segs[start];
	if (kind === 'products' || kind === 'stream' || kind === 'game-hub') {
		const productId = normalizeProductIdSegment(segs[start + 1] ?? '');
		if (!productId) return null;
		if (segs[start + 3] !== undefined) return null;
		return { productId, slug: safeSlugFromPathSegment(segs[start + 2]) };
	}
	return null;
}

/** Index of the `play` segment for www.xbox.com routes (root /play or legacy /xbox/cloud/play). */
function xboxPlaySegmentIndex(pathname: string, segs: string[]): number {
	const locale = playLocaleFromPathname(pathname);
	const start = locale ? 1 : 0;
	if (segs[start] === 'play') return start;
	if (segs[start] === 'xbox' && segs[start + 1] === 'cloud' && segs[start + 2] === 'play') {
		return start + 2;
	}
	return -1;
}

function refFromXboxPlayPath(pathname: string): GameRef | null {
	const segs = segments(pathname);
	const playIdx = xboxPlaySegmentIndex(pathname, segs);
	if (playIdx < 0) return null;
	const kind = segs[playIdx + 1];
	if (kind === 'games') {
		const slugSeg = segs[playIdx + 2];
		const idSeg = segs[playIdx + 3];
		const productId = normalizeProductIdSegment(idSeg ?? '');
		if (!productId) return null;
		if (segs[playIdx + 4] !== undefined) return null;
		return { productId, slug: safeSlugFromPathSegment(slugSeg) };
	}
	if (kind === 'launch') {
		// Explicit launch templates only:
		//   .../play/launch/<id>[/<slug>]
		//   .../play/launch/<slug>/<id>  (observed Xbox SPA order, e.g. Fortnite)
		if (segs[playIdx + 4] !== undefined) return null;
		const a = segs[playIdx + 2];
		const b = segs[playIdx + 3];
		const idFirst = normalizeProductIdSegment(a ?? '');
		if (idFirst) {
			return { productId: idFirst, slug: safeSlugFromPathSegment(b) };
		}
		const idSecond = normalizeProductIdSegment(b ?? '');
		if (idSecond) {
			return { productId: idSecond, slug: safeSlugFromPathSegment(a) };
		}
		return null;
	}
	return null;
}

/**
 * Extract product id + optional slug only from explicit Xbox game routes
 * (preview /products, legacy /stream, localized or root /play/games|launch,
 * and declared legacy /{locale}/xbox/cloud/play/games|launch).
 */
export function gameRefFromPath(pathname: string): GameRef | null {
	return refFromPlayPreviewPath(pathname) ?? refFromXboxPlayPath(pathname);
}

/**
 * Boilerplate document-title segments that are NOT a real game name. When the
 * parsed segment is one of these (case-insensitive), we fall back to the slug.
 */
const TITLE_BOILERPLATE = new Set([
	'xbox',
	'xbox cloud gaming',
	'xbox cloud gaming (beta)',
	'play',
	'game stream',
]);

/**
 * Derive a human game name from the document title, falling back to a prettified
 * slug. Xbox titles look like "Play \u27e8Game\u27e9 | Xbox Cloud Gaming (Beta)" or
 * "\u27e8Game\u27e9 | Xbox". Strategy: strip a leading "Play ", take the segment before
 * the first " | ", trim; if that is empty or recognised boilerplate, prettify the
 * slug. Defensive: handles empty title/slug (returns "" when both are empty).
 */
export function titleGameName(title: string): string {
	const raw = typeof title === 'string' ? title : '';
	// Take the segment before the first " | " separator, then strip a leading "Play ".
	const candidate = (raw.split('|')[0] ?? '').replace(/^\s*play\s+/i, '').trim();
	return candidate.length > 0 && !TITLE_BOILERPLATE.has(candidate.toLowerCase()) ? candidate : '';
}

export function gameNameFromTitle(title: string, slug: string): string {
	return titleGameName(title) || prettifySlug(typeof slug === 'string' ? slug : '');
}
