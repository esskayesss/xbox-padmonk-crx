// Pure URL/path helpers for Xbox Cloud Gaming surfaces: route parsing, surface
// detection, and canonical game URLs. Shared by content, worker, and Options.

import { prettifySlug } from './labels';
import { normalizePlayLocale, playLocaleFromPathname } from './game-locale';
import type { GameSurface } from './game-surfaces';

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
const ENCODED_SLUG_SEGMENT_RE = /^(?:[a-zA-Z0-9._~-]|%[0-9A-Fa-f]{2})+$/;
const DECODED_SLUG_RE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}._~-]*$/u;

/**
 * Preserve a localized slug path segment when URL-safe; otherwise omit.
 * Percent-encoded localized slugs (e.g. Japanese titles) are kept in their
 * encoded form when they decode to letters/numbers/hyphens only.
 */
export function safeSlugFromPathSegment(segment: string | undefined): string {
	if (!segment || !segment.trim()) return '';
	const trimmed = segment.trim();
	if (PRODUCT_ID_LENIENT_RE.test(trimmed)) return '';
	if (SAFE_SLUG_SEGMENT_RE.test(trimmed)) return trimmed;
	if (!trimmed.includes('%') || !ENCODED_SLUG_SEGMENT_RE.test(trimmed)) return '';
	try {
		return DECODED_SLUG_RE.test(decodeURIComponent(trimmed)) ? trimmed : '';
	} catch {
		return '';
	}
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

/** Classify an absolute page URL (or URL + pathname) into a supported game surface. */
export function detectGameSurface(input: string | URL): GameSurface | null {
	let url: URL;
	try {
		url = typeof input === 'string' ? new URL(input) : input;
	} catch {
		return null;
	}
	if (url.protocol !== 'https:') return null;
	const host = url.hostname.toLowerCase();
	const path = url.pathname;
	if (host === 'play.xbox.com') return 'play-preview';
	if (host === 'www.xbox.com') {
		if (/\/play(\/|$)/.test(path)) return 'xbox-play';
	}
	return null;
}

function sanitizeSlugSegment(slug: string): string {
	let decoded = slug;
	try {
		decoded = decodeURIComponent(slug);
	} catch {
		/* keep raw slug */
	}
	return decoded
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}-]+/gu, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
}

function encodeSlugPathSegment(slug: string): string {
	return slug
		.split('/')
		.map((part) => encodeURIComponent(part))
		.join('/');
}

/**
 * Build launch URL for an explicit game action. Never returns product/store or
 * metadata-detail routes. Product ID must already be canonical uppercase Xbox ID.
 */
export function buildGameLaunchUrl(
	surface: GameSurface,
	productId: string,
	options?: { slug?: string; locale?: string },
): string | null {
	if (!PRODUCT_ID_RE.test(productId)) return null;
	const slug = options?.slug ? sanitizeSlugSegment(options.slug) : '';
	const suffix = slug ? `/${encodeSlugPathSegment(slug)}` : '';
	if (surface === 'play-preview') {
		return `https://play.xbox.com/stream/${productId}${suffix}`;
	}
	const locale = options?.locale ? normalizePlayLocale(options.locale) : undefined;
	const launchPath = slug ? `${suffix}/${productId}` : `/${productId}`;
	return `https://www.xbox.com/${locale ?? 'en-US'}/play/launch${launchPath}`;
}

/**
 * Build a canonical game route URL for the active surface. Returns null when
 * productId is invalid or required slug is missing/unsafe.
 *
 * Note: xbox-play without slug falls back to the launch route; use
 * {@link buildGameDetailsUrl} when a launch route is never acceptable.
 */
export function buildGameRouteUrl(
	surface: GameSurface,
	productId: string,
	options?: { slug?: string; locale?: string },
): string | null {
	if (!PRODUCT_ID_RE.test(productId)) return null;
	const slugRaw = options?.slug ? sanitizeSlugSegment(options.slug) : '';
	if (surface === 'play-preview') {
		if (slugRaw) {
			return `https://play.xbox.com/products/${productId}/${encodeSlugPathSegment(slugRaw)}`;
		}
		return `https://play.xbox.com/products/${productId}`;
	}
	const locale = options?.locale ? normalizePlayLocale(options.locale) : undefined;
	const loc = locale ?? 'en-US';
	if (slugRaw) {
		return `https://www.xbox.com/${loc}/play/games/${encodeSlugPathSegment(slugRaw)}/${productId}`;
	}
	return `https://www.xbox.com/${loc}/play/launch/${productId}`;
}

/**
 * Stable user-facing game detail URL (never a launch route): stored preview
 * surface → play.xbox.com product page; otherwise xbox.com games page when a
 * usable slug exists, else the play.xbox.com product page.
 */
export function buildGameDetailsUrl(
	productId: string,
	game: { slug?: string; surface?: GameSurface; locale?: string },
): string | null {
	if (!PRODUCT_ID_RE.test(productId)) return null;
	const options = { slug: game.slug, locale: game.locale };
	if (game.surface !== 'play-preview' && game.slug && sanitizeSlugSegment(game.slug)) {
		return buildGameRouteUrl('xbox-play', productId, options);
	}
	return buildGameRouteUrl('play-preview', productId, options);
}

/** Resolve product id + optional locale from a location URL on a known surface. */
export function gameContextFromUrl(
	url: string | URL,
): { surface: GameSurface; productId: string; slug?: string; locale?: string } | null {
	const surface = detectGameSurface(url);
	if (!surface) return null;
	let parsed: URL;
	try {
		parsed = typeof url === 'string' ? new URL(url) : url;
	} catch {
		return null;
	}
	const ref = gameRefFromPath(parsed.pathname);
	if (!ref) return null;
	const locale = playLocaleFromPathname(parsed.pathname);
	return {
		surface,
		productId: ref.productId,
		slug: ref.slug || undefined,
		locale,
	};
}
