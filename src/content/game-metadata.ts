// Pure helpers for Xbox Cloud Gaming page metadata (www.xbox.com/play + play.xbox.com).
// No chrome.*; bridge integration is a later phase.

import { normalizeStoreImageUrl } from '../core/game-art';
import { normalizePlayLocale, playLocaleFromPathname } from '../core/game-locale';
import type { GameImageKind, GameSurface } from '../core/game-surfaces';
import { PRODUCT_ID_RE, gameRefFromPath } from './page-match';

export type { GameImageKind, GameSurface } from '../core/game-surfaces';
export { normalizeStoreImageUrl, normalizeCatalogImageUrl } from '../core/game-art';

export interface GameMetadataDomImage {
	src: string;
	currentSrc?: string;
	alt?: string;
	width?: number;
	height?: number;
	naturalWidth?: number;
	naturalHeight?: number;
	/** Native image completion state; dimensions are trusted only after load. */
	complete?: boolean;
	/** When set, image is only eligible if this is true (e.g. tied to page h1). */
	titleLinked?: boolean;
	/** Catalog art bound to a specific product id (provenance from DOM adapter). */
	associatedProductId?: string;
	/** True when the live page adapter tied this image to the current route/game. */
	routeBound?: boolean;
	/** data-* and aria hints for ranking */
	posterHint?: boolean;
	tileHint?: boolean;
	/** Fixture/live adapter marks decorative chrome (hero backgrounds, etc.). */
	decorativeHint?: boolean;
}

/** Minimal DOM surface for extraction (real Document in production, fixture adapter in tests). */
export interface SsrGameMetadataRecord {
	storeId: string;
	productTitle: string;
	posterUrl?: string;
	tileUrl?: string;
	heroUrl?: string;
}

/** Minimal DOM surface for extraction (real Document in production, fixture adapter in tests). */
export interface GameMetadataDom {
	title: string;
	/** Primary on-page title (h1), trimmed text or ''. */
	h1Text: string;
	images: readonly GameMetadataDomImage[];
	ogImage: string;
	/** Strictly parsed from script#__SSR_LOADER_DATA__[type=application/json] only. */
	ssrRecords?: readonly SsrGameMetadataRecord[];
}

export interface GameMetadataContext {
	productId: string;
	slug?: string;
	locale?: string;
}

export interface ExtractedGameImage {
	url: string;
	kind: GameImageKind;
}

/** Pure route-bound catalog candidate. Session performs async load + ratio checks. */
export interface GameMetadataCatalogCandidate extends ExtractedGameImage {
	source: 'ssr' | 'catalog' | 'dom' | 'dom-background';
	width?: number;
	height?: number;
	/** DOM candidates can already be loaded; SSR URLs require a loader. */
	loaded?: boolean;
}

export interface ExtractedGameMetadata {
	name: string;
	surface: GameSurface;
	locale: string | undefined;
	image: ExtractedGameImage | null;
	/** Ordered poster > tile > hero candidates, deduped by kind+URL. */
	candidates?: readonly GameMetadataCatalogCandidate[];
}

/** Classify an absolute page URL (or URL + pathname) into a supported game surface. */
export function detectGameSurface(input: string | URL): GameSurface | null {
	let url: URL;
	try {
		url = typeof input === 'string' ? new URL(input) : input;
	} catch {
		return null;
	}
	const host = url.hostname.toLowerCase();
	const path = url.pathname;
	if (host === 'play.xbox.com') return 'play-preview';
	if (host === 'www.xbox.com' || host === 'xbox.com') {
		if (/\/play(\/|$)/.test(path)) return 'xbox-play';
	}
	return null;
}

/** Locale segment from an xbox.com pathname (e.g. /en-US/play/... -> en-US). */
export function localeFromXboxPlayPath(pathname: string): string | undefined {
	return playLocaleFromPathname(pathname);
}

function sanitizeSlugSegment(slug: string): string {
	return slug
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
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
 * Note: xbox-play without slug falls back to the launch route. Background
 * refresh must use {@link buildRefreshRouteUrl} instead — launch is never safe
 * for inactive metadata capture.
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
 * Build a URL safe for background metadata refresh.
 * - xbox-play: `/play/games/{slug}/{id}` only when a safe slug exists — NEVER launch.
 * - play-preview: `/products/{id}/{slug?}`.
 */
export function buildRefreshRouteUrl(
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
	// Stable refresh requires a real games detail route; launch is never used.
	if (!slugRaw) return null;
	const locale = options?.locale ? normalizePlayLocale(options.locale) : undefined;
	const loc = locale ?? 'en-US';
	return `https://www.xbox.com/${loc}/play/games/${encodeSlugPathSegment(slugRaw)}/${productId}`;
}

export interface RefreshAttempt {
	surface: GameSurface;
	url: string;
}

/**
 * Ordered, deduped refresh surfaces for a durable seen-game entry:
 * stored successful surface first, then stable xbox-play, then play-preview.
 */
export function buildRefreshAttemptOrder(
	productId: string,
	game: { slug?: string; surface?: GameSurface; locale?: string },
): RefreshAttempt[] {
	if (!PRODUCT_ID_RE.test(productId)) return [];
	const slug = game.slug;
	const locale = game.locale;
	const attempts: RefreshAttempt[] = [];
	const seenUrls = new Set<string>();

	const push = (surface: GameSurface): void => {
		const url = buildRefreshRouteUrl(surface, productId, { slug, locale });
		if (!url || seenUrls.has(url)) return;
		seenUrls.add(url);
		attempts.push({ surface, url });
	};

	if (game.surface === 'xbox-play' || game.surface === 'play-preview') {
		push(game.surface);
	}
	push('xbox-play');
	push('play-preview');
	return attempts;
}

function effectiveImageDimensions(img: GameMetadataDomImage): { w: number; h: number } {
	const nw = img.naturalWidth ?? 0;
	const nh = img.naturalHeight ?? 0;
	if (nw > 0 && nh > 0) return { w: nw, h: nh };
	const w = img.width ?? 0;
	const h = img.height ?? 0;
	if (w > 0 && h > 0) return { w, h };
	return { w: 0, h: 0 };
}

function effectiveImageSrc(img: GameMetadataDomImage): string {
	const current = img.currentSrc?.trim();
	if (current) return current;
	return (img.src ?? '').trim();
}

function imageArea(img: GameMetadataDomImage): number {
	const { w, h } = effectiveImageDimensions(img);
	return w > 0 && h > 0 ? w * h : 0;
}

function portraitRatio(img: GameMetadataDomImage): number | null {
	const { w, h } = effectiveImageDimensions(img);
	if (w <= 0 || h <= 0) return null;
	return h / w;
}

/** Normalize a game title for identity comparisons (h1/alt/stale-header). */
export function normalizeGameTitle(text: string): string {
	return text
		.replace(/[™®©]/gu, '')
		.normalize('NFKC')
		.toLocaleLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
}

/** Exact normalized equality between h1 and alt. */
export function titlesAlign(alt: string, h1: string): boolean {
	const a = normalizeGameTitle(alt);
	const h = normalizeGameTitle(h1);
	if (!a || !h || a.length < 3 || h.length < 3) return false;
	return a === h;
}

const HEADER_BOX_ART_TEST_ID = 'productdetailsheaderboxart';

function attrLower(el: Element, name: string): string {
	return (el.getAttribute(name) ?? '').trim().toLowerCase();
}

/** True when DOM marks this image as Xbox header box art (attribute casing normalized). */
export function isHeaderBoxArtElement(el: Element): boolean {
	const testId = attrLower(el, 'data-testid') || attrLower(el, 'data-test-id');
	return testId === HEADER_BOX_ART_TEST_ID;
}

function classTokens(el: Element): string[] {
	const raw =
		typeof (el as HTMLElement).className === 'string'
			? ((el as HTMLElement).className as string)
			: (el.getAttribute('class') ?? '');
	return raw.toLowerCase().split(/\s+/).filter(Boolean);
}

function isDecorativeElement(el: Element, alt: string): boolean {
	const role = attrLower(el, 'role');
	if (role === 'presentation' || role === 'none') return true;
	if (attrLower(el, 'aria-hidden') === 'true') return true;
	const classes = classTokens(el);
	if (
		classes.some((c) => c === 'gallery-image' || c.includes('gallery') || c.includes('hero-bg'))
	) {
		return true;
	}
	return altLooksGenericDecorative(alt);
}

const MAX_SSR_LOADER_CHARACTERS = 1_000_000;
const ssrLoaderCache = new WeakMap<
	Document,
	{ text: string; records: readonly SsrGameMetadataRecord[] }
>();

function ssrString(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

/** Strict, bounded parse of known Xbox loader root. Unknown shapes are ignored. */
export function parseSsrLoaderData(text: string): readonly SsrGameMetadataRecord[] {
	if (!text || text.length > MAX_SSR_LOADER_CHARACTERS) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return [];
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
	const json = (parsed as Record<string, unknown>).json;
	if (typeof json !== 'object' || json === null || Array.isArray(json)) return [];
	const queries = (json as Record<string, unknown>).queries;
	if (!Array.isArray(queries)) return [];
	const records: SsrGameMetadataRecord[] = [];
	for (const query of queries) {
		if (typeof query !== 'object' || query === null || Array.isArray(query)) continue;
		const state = (query as Record<string, unknown>).state;
		if (typeof state !== 'object' || state === null || Array.isArray(state)) continue;
		const data = (state as Record<string, unknown>).data;
		if (typeof data !== 'object' || data === null || Array.isArray(data)) continue;
		const row = data as Record<string, unknown>;
		const storeId = ssrString(row.StoreId);
		if (!storeId) continue;
		const imageUrl = (field: string): string | undefined => {
			const value = row[field];
			if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
			const url = ssrString((value as Record<string, unknown>).URL);
			return normalizeStoreImageUrl(url) ?? undefined;
		};
		records.push({
			storeId,
			productTitle: ssrString(row.ProductTitle),
			...(imageUrl('Image_Poster') ? { posterUrl: imageUrl('Image_Poster') } : {}),
			...(imageUrl('Image_Tile') ? { tileUrl: imageUrl('Image_Tile') } : {}),
			...(imageUrl('Image_Hero') ? { heroUrl: imageUrl('Image_Hero') } : {}),
		});
	}
	return records;
}

function ssrRecordsFromDocument(doc: Document): readonly SsrGameMetadataRecord[] {
	const script = doc.querySelector('script#__SSR_LOADER_DATA__[type="application/json"]');
	const text = script?.textContent ?? '';
	const cached = ssrLoaderCache.get(doc);
	if (cached?.text === text) return cached.records;
	const records = parseSsrLoaderData(text);
	ssrLoaderCache.set(doc, { text, records });
	return records;
}

function readImageDimensions(img: HTMLImageElement): {
	width?: number;
	height?: number;
	naturalWidth?: number;
	naturalHeight?: number;
} {
	const width = img.width || undefined;
	const height = img.height || undefined;
	const naturalWidth = img.naturalWidth || undefined;
	const naturalHeight = img.naturalHeight || undefined;
	return {
		...(width ? { width } : {}),
		...(height ? { height } : {}),
		...(naturalWidth ? { naturalWidth } : {}),
		...(naturalHeight ? { naturalHeight } : {}),
	};
}

/**
 * Production Document → GameMetadataDom adapter. Evidence only from concrete DOM:
 * h1 exact-alt linkage, header box-art test id, decorative roles/classes, title-linked tiles.
 * Never fabricates routeBound for arbitrary images. SSR Image_Poster omitted unless proven.
 */
export function buildGameMetadataDom(doc: Document): GameMetadataDom {
	const title = typeof doc.title === 'string' ? doc.title : '';
	const h1Text = (doc.querySelector('h1')?.textContent ?? '').replace(/\s+/g, ' ').trim();
	const ogImage =
		doc.querySelector('meta[property="og:image"]')?.getAttribute('content')?.trim() ?? '';
	const images: GameMetadataDomImage[] = [];
	const list = typeof doc.images !== 'undefined' ? Array.from(doc.images) : [];
	for (const img of list) {
		const src = (img.currentSrc || img.src || '').trim();
		if (!src) continue;
		const alt = (img.getAttribute('alt') ?? img.alt ?? '').trim();
		const dims = readImageDimensions(img);
		const headerBound = isHeaderBoxArtElement(img);
		const titleLinked = h1Text ? titlesAlign(alt, h1Text) : false;
		// Header box art is route-bound only when test-id AND exact h1↔alt linkage.
		// Poster/class hints alone never prove identity for the current product.
		const routeBound = headerBound && titleLinked;
		const decorative = isDecorativeElement(img, alt);
		const classes = classTokens(img);
		const posterHint =
			headerBound ||
			classes.some((c) => c.includes('poster') || c.includes('boxart') || c.includes('box-art'));
		const tileHint =
			!headerBound &&
			(classes.some((c) => c.includes('tile') || c.includes('thumbnail')) ||
				(titleLinked && !posterHint));

		images.push({
			src: img.src || src,
			...(img.currentSrc ? { currentSrc: img.currentSrc } : {}),
			alt,
			...dims,
			...(img.complete && img.naturalWidth > 0 && img.naturalHeight > 0 ? { complete: true } : {}),
			// Only mark provenance when DOM evidence supports it.
			...(titleLinked ? { titleLinked: true } : {}),
			...(routeBound ? { routeBound: true } : {}),
			...(posterHint ? { posterHint: true } : {}),
			...(tileHint ? { tileHint: true } : {}),
			...(decorative ? { decorativeHint: true } : {}),
		});
	}
	return { title, h1Text, images, ogImage, ssrRecords: ssrRecordsFromDocument(doc) };
}

/** Identity-bound extract for a live Document on a known surface. */
export function extractGameMetadataFromDocument(
	doc: Document,
	context: GameMetadataContext,
	surface: GameSurface,
): ExtractedGameMetadata {
	return extractGameMetadataFromDom(buildGameMetadataDom(doc), context, surface);
}

function classifyImageKind(img: GameMetadataDomImage): 'poster' | 'tile' {
	if (img.posterHint && !img.tileHint) return 'poster';
	const ratio = portraitRatio(img);
	return ratio !== null && ratio >= 1.2 ? 'poster' : 'tile';
}

function hasProvenIdentity(
	img: GameMetadataDomImage,
	context: GameMetadataContext,
	h1Text: string,
): boolean {
	if (img.associatedProductId !== undefined) return img.associatedProductId === context.productId;
	return img.routeBound === true || img.titleLinked === true || titlesAlign(img.alt ?? '', h1Text);
}

/** Generic decorative alt labels — not substrings inside real game titles. */
const GENERIC_DECORATIVE_ALT_RE =
	/^(?:background|hero(?:\s+image|\s+banner)?|gallery(?:\s+image|\s+shot)?|screenshot|banner|logo|placeholder|carousel)$/i;

function altLooksGenericDecorative(alt: string): boolean {
	const trimmed = alt.trim();
	return (
		Boolean(trimmed) &&
		(GENERIC_DECORATIVE_ALT_RE.test(trimmed) || /^(?:gallery|screenshot)\s+/i.test(trimmed))
	);
}

function hasLoadedImageEvidence(img: GameMetadataDomImage): boolean {
	return img.complete === true && (img.naturalWidth ?? 0) > 0 && (img.naturalHeight ?? 0) > 0;
}

function domCandidate(
	img: GameMetadataDomImage,
	url: string,
	kind: GameImageKind,
	source: 'dom' | 'dom-background' = 'dom',
): GameMetadataCatalogCandidate {
	const { w, h } = effectiveImageDimensions(img);
	return {
		url,
		kind,
		source,
		...(w ? { width: w } : {}),
		...(h ? { height: h } : {}),
		...(hasLoadedImageEvidence(img) ? { loaded: true } : {}),
	};
}

function candidateDimensionValid(candidate: GameMetadataCatalogCandidate): boolean {
	if (!candidate.width || !candidate.height) return true; // loader/session must prove dimensions.
	if (candidate.kind === 'poster') return candidate.height / candidate.width >= 1.2;
	if (candidate.kind === 'hero') return candidate.width / candidate.height >= 1.35;
	// Tiles span square art and modestly rectangular catalog cards, never banners.
	const ratio = candidate.width / candidate.height;
	return ratio >= 0.65 && ratio <= 1.6;
}

function dedupeCandidates(
	candidates: readonly GameMetadataCatalogCandidate[],
): readonly GameMetadataCatalogCandidate[] {
	const seen = new Set<string>();
	return candidates.filter((candidate) => {
		const key = `${candidate.kind}\0${candidate.url}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** Ordered route-bound catalog art: SSR poster, DOM poster, tile, SSR hero, DOM background hero. */
export function extractCatalogCandidates(
	dom: GameMetadataDom,
	context: GameMetadataContext,
): readonly GameMetadataCatalogCandidate[] {
	const h1 = dom.h1Text.trim();
	const ssr = (dom.ssrRecords ?? []).filter((record) => record.storeId === context.productId);
	const candidates: GameMetadataCatalogCandidate[] = [];
	for (const record of ssr) {
		if (record.posterUrl) candidates.push({ url: record.posterUrl, kind: 'poster', source: 'ssr' });
	}

	const eligibleDom = dom.images
		.map((img) => ({ img, url: normalizeStoreImageUrl(effectiveImageSrc(img)) }))
		.filter((entry): entry is { img: GameMetadataDomImage; url: string } => Boolean(entry.url))
		.filter(
			({ img }) =>
				img.decorativeHint !== true &&
				!altLooksGenericDecorative(img.alt ?? '') &&
				img.titleLinked !== false &&
				hasProvenIdentity(img, context, h1),
		)
		.sort((left, right) => imageArea(right.img) - imageArea(left.img));
	for (const { img, url } of eligibleDom) {
		if (classifyImageKind(img) === 'poster') candidates.push(domCandidate(img, url, 'poster'));
	}

	for (const record of ssr) {
		if (record.tileUrl && h1 && titlesAlign(record.productTitle, h1)) {
			candidates.push({ url: record.tileUrl, kind: 'tile', source: 'ssr' });
		}
	}
	for (const { img, url } of eligibleDom) {
		if (classifyImageKind(img) !== 'tile') continue;
		if (
			img.titleLinked === true ||
			img.associatedProductId === context.productId ||
			(img.routeBound === true && titlesAlign(img.alt ?? '', h1))
		) {
			candidates.push(domCandidate(img, url, 'tile'));
		}
	}

	for (const record of ssr) {
		if (record.heroUrl) candidates.push({ url: record.heroUrl, kind: 'hero', source: 'ssr' });
	}
	for (const img of dom.images) {
		const url = normalizeStoreImageUrl(effectiveImageSrc(img));
		const { w, h } = effectiveImageDimensions(img);
		const isBackground = img.decorativeHint === true || altLooksGenericDecorative(img.alt ?? '');
		if (
			url &&
			isBackground &&
			img.titleLinked === true &&
			img.routeBound === true &&
			(w === 0 || h === 0 || w / h >= 1.35)
		) {
			candidates.push(domCandidate(img, url, 'hero', 'dom-background'));
		}
	}
	return dedupeCandidates(candidates);
}

/** Identity-bound metadata extraction. Session performs image-load barrier before persistence. */
export function extractGameMetadataFromDom(
	dom: GameMetadataDom,
	context: GameMetadataContext,
	surface: GameSurface,
): ExtractedGameMetadata {
	const h1 = dom.h1Text.trim();
	const ssrName = (dom.ssrRecords ?? []).find(
		(record) => record.storeId === context.productId,
	)?.productTitle;
	const candidates = extractCatalogCandidates(dom, context);
	const best = candidates.find(candidateDimensionValid);
	return {
		name: ssrName || h1,
		surface,
		locale: context.locale,
		image: best ? { url: best.url, kind: best.kind } : null,
		candidates,
	};
}

/** Resolve product id + optional locale from a location URL on a known surface. */
export function gameContextFromUrl(
	url: string | URL,
): (GameMetadataContext & { surface: GameSurface }) | null {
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
	const locale = surface === 'xbox-play' ? playLocaleFromPathname(parsed.pathname) : undefined;
	return {
		surface,
		productId: ref.productId,
		slug: ref.slug || undefined,
		locale,
	};
}
