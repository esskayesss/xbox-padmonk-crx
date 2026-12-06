// Pure helpers for Xbox Cloud Gaming page metadata (www.xbox.com/play + play.xbox.com).
// No chrome.*; bridge integration is a later phase.

import { normalizeStoreImageUrl } from '../core/game-art';
import { playLocaleFromPathname } from '../core/game-locale';
import { gameRefFromPath, titleGameName } from '../core/game-route';
import type { GameImageKind, GameSurface } from '../core/game-surfaces';
export {
	buildGameDetailsUrl,
	buildGameLaunchUrl,
	buildGameRouteUrl,
	detectGameSurface,
	gameContextFromUrl,
} from '../core/game-route';

export type { GameImageKind, GameSurface } from '../core/game-surfaces';
export { normalizeStoreImageUrl } from '../core/game-art';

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
	/** Optional stream application aria-label (e.g. "Game Stream for Fortnite"). */
	applicationLabel?: string;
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

/** Locale segment from an xbox.com pathname (e.g. /en-US/play/... -> en-US). */
export function localeFromXboxPlayPath(pathname: string): string | undefined {
	return playLocaleFromPathname(pathname);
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

/** Site chrome headings that are never a game title (normalized form). */
const BOILERPLATE_TITLES = new Set([
	'xbox',
	'xbox cloud gaming',
	'xbox cloud gaming beta',
	'cloud gaming',
	'play',
	'game stream',
	'home',
	'library',
	'my library',
	'store',
	'search',
	'settings',
	'game pass',
	'xbox game pass',
	'sign in',
]);

/** True when a heading is site chrome rather than a game title. */
export function isBoilerplateTitle(text: string): boolean {
	const norm = normalizeGameTitle(text);
	return norm.length === 0 || BOILERPLATE_TITLES.has(norm);
}

const ALT_ART_SUFFIX_RE =
	/\s+(?:box\s+art|key\s+art|game\s+art|poster|cover|tile|thumbnail|artwork)$/i;

/** Exact normalized equality between h1/page title and alt (ignoring art-label suffixes). */
export function titlesAlign(alt: string, h1: string): boolean {
	const a = normalizeGameTitle(alt).replace(ALT_ART_SUFFIX_RE, '').trim();
	const h = normalizeGameTitle(h1);
	if (!a || !h || a.length < 3 || h.length < 3) return false;
	return a === h;
}

const STREAM_APP_PREFIX_RE = /^game\s+stream\s+for\s+/i;

function resolveDomTitle(h1Text: string, docTitle: string, applicationLabel = ''): string {
	const h1 = h1Text.trim();
	if (!isBoilerplateTitle(h1)) return h1;
	const fromTitle = titleGameName(docTitle);
	if (!isBoilerplateTitle(fromTitle)) return fromTitle;
	const fromApp = applicationLabel.trim().replace(STREAM_APP_PREFIX_RE, '').trim();
	return isBoilerplateTitle(fromApp) ? '' : fromApp;
}

function productIdFromClosestLink(el: Element): string | undefined {
	const anchor = typeof el.closest === 'function' ? el.closest('a[href]') : null;
	const href = anchor?.getAttribute?.('href')?.trim();
	if (!href) return undefined;
	try {
		const pathname = new URL(href, 'https://www.xbox.com').pathname;
		return gameRefFromPath(pathname)?.productId;
	} catch {
		return undefined;
	}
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
	const h1Text =
		Array.from(doc.querySelectorAll('h1'))
			.map((h1) => (h1.textContent ?? '').replace(/\s+/g, ' ').trim())
			.find((text) => !isBoilerplateTitle(text)) ?? '';
	const applicationLabel =
		doc.querySelector('[role="application"][aria-label]')?.getAttribute('aria-label')?.trim() ?? '';
	const pageTitle = resolveDomTitle(h1Text, title, applicationLabel);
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
		const associatedProductId = productIdFromClosestLink(img);
		const titleLinked = pageTitle ? titlesAlign(alt, pageTitle) : false;
		// Header box art is route-bound only when test-id AND exact title↔alt linkage.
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
			...(associatedProductId ? { associatedProductId } : {}),
			...(titleLinked ? { titleLinked: true } : {}),
			...(routeBound ? { routeBound: true } : {}),
			...(posterHint ? { posterHint: true } : {}),
			...(tileHint ? { tileHint: true } : {}),
			...(decorative ? { decorativeHint: true } : {}),
		});
	}
	return {
		title,
		h1Text,
		...(applicationLabel ? { applicationLabel } : {}),
		images,
		ogImage,
		ssrRecords: ssrRecordsFromDocument(doc),
	};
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
	const pageTitle = resolveDomTitle(dom.h1Text, dom.title, dom.applicationLabel);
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
				hasProvenIdentity(img, context, pageTitle),
		)
		.sort((left, right) => imageArea(right.img) - imageArea(left.img));
	for (const { img, url } of eligibleDom) {
		if (classifyImageKind(img) === 'poster') candidates.push(domCandidate(img, url, 'poster'));
	}

	for (const record of ssr) {
		if (record.tileUrl && pageTitle && titlesAlign(record.productTitle, pageTitle)) {
			candidates.push({ url: record.tileUrl, kind: 'tile', source: 'ssr' });
		}
	}
	for (const { img, url } of eligibleDom) {
		if (classifyImageKind(img) !== 'tile') continue;
		if (
			img.titleLinked === true ||
			img.associatedProductId === context.productId ||
			(img.routeBound === true && titlesAlign(img.alt ?? '', pageTitle))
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
	const pageTitle = resolveDomTitle(dom.h1Text, dom.title, dom.applicationLabel);
	const ssrName = (dom.ssrRecords ?? []).find(
		(record) => record.storeId === context.productId,
	)?.productTitle;
	const candidates = extractCatalogCandidates(dom, context);
	const best = candidates.find(candidateDimensionValid);
	return {
		name: ssrName || pageTitle,
		surface,
		locale: context.locale,
		image: best ? { url: best.url, kind: best.kind } : null,
		candidates,
	};
}

export interface ClickedCardMetadata {
	productId: string;
	name?: string;
	imageUrl?: string;
	imageKind?: GameImageKind;
}

const CARD_METADATA_SPLIT_RE = /\s*,\s*(?:played\b|$)/i;

function cleanCardTitle(raw: string): string | undefined {
	let text = raw.replace(/\s+/g, ' ').trim();
	if (!text) return undefined;
	// play.xbox.com tile text looks like "Call of Duty® , Played 25m ago ," or "33 Immortals , Thunder Lotus ,".
	if (text.includes(' , ')) {
		text = text.split(' , ')[0]?.trim() ?? '';
	} else {
		text = text.split(CARD_METADATA_SPLIT_RE)[0]?.trim() ?? '';
	}
	text = text.replace(ALT_ART_SUFFIX_RE, '').replace(/,\s*$/, '').trim();
	return text && !isBoilerplateTitle(text) ? text : undefined;
}

/** Read product id, title, and store cover from an Xbox game card `<a href="...">`. */
export function extractCardMetadataFromAnchor(anchor: Element): ClickedCardMetadata | null {
	const href = anchor.getAttribute?.('href')?.trim();
	if (!href) return null;
	let pathname: string;
	try {
		pathname = new URL(href, 'https://www.xbox.com').pathname;
	} catch {
		return null;
	}
	const ref = gameRefFromPath(pathname);
	if (!ref) return null;

	let imgs = Array.from(anchor.querySelectorAll('img'));
	if (imgs.length === 0 && anchor.parentElement) {
		const siblingLinks = anchor.parentElement.querySelectorAll('a[href]');
		if (siblingLinks.length === 1) {
			imgs = Array.from(anchor.parentElement.querySelectorAll('img'));
		}
	}
	let bestImg: { url: string; kind: GameImageKind; area: number; alt: string } | null = null;
	for (const img of imgs) {
		const rawSrc = (img.currentSrc || img.src || '').trim();
		const url = normalizeStoreImageUrl(rawSrc);
		if (!url) continue;
		const alt = (img.getAttribute('alt') ?? img.alt ?? '').trim();
		if (isDecorativeElement(img, alt)) continue;
		const w = img.naturalWidth || img.width || 0;
		const h = img.naturalHeight || img.height || 0;
		const kind: GameImageKind =
			w > 0 && h > 0 ? (h / w >= 1.2 ? 'poster' : w / h >= 1.35 ? 'hero' : 'tile') : 'poster';
		const area = w * h;
		if (!bestImg || area > bestImg.area) {
			bestImg = { url, kind, area, alt };
		}
	}

	const name =
		cleanCardTitle(bestImg?.alt ?? '') ||
		cleanCardTitle(anchor.getAttribute('aria-label') ?? '') ||
		cleanCardTitle(anchor.textContent ?? '');
	if (!name && !bestImg) return null;
	return {
		productId: ref.productId,
		...(name ? { name } : {}),
		...(bestImg ? { imageUrl: bestImg.url, imageKind: bestImg.kind } : {}),
	};
}

/**
 * Passively read product id, title, and store cover from a clicked or focused
 * Xbox game card (`<a href="...">`) so direct `/launch/` or `/stream/` visits
 * keep the card's art.
 */
export function extractClickedCardMetadata(target: EventTarget | null): ClickedCardMetadata | null {
	if (!target || typeof (target as Element).closest !== 'function') return null;
	const anchor = (target as Element).closest('a[href]');
	return anchor ? extractCardMetadataFromAnchor(anchor) : null;
}

/** Passively scan all visible Xbox game card links in the document (no network). */
export function extractCatalogCardsFromDocument(
	doc: Pick<Document, 'querySelectorAll'>,
): ClickedCardMetadata[] {
	const byId = new Map<string, ClickedCardMetadata>();
	const anchors = doc.querySelectorAll('a[href]');
	for (const anchor of anchors) {
		const card = extractCardMetadataFromAnchor(anchor);
		if (!card) continue;
		const prev = byId.get(card.productId);
		// Prefer poster over tile/hero when the same game appears in multiple rails.
		if (
			!prev ||
			(card.imageKind === 'poster' && prev.imageKind !== 'poster') ||
			(!prev.imageUrl && card.imageUrl)
		) {
			byId.set(card.productId, {
				productId: card.productId,
				...(card.name || prev?.name ? { name: card.name || prev?.name } : {}),
				...(card.imageUrl || prev?.imageUrl
					? {
							imageUrl: card.imageUrl || prev?.imageUrl,
							imageKind: card.imageUrl ? card.imageKind : prev?.imageKind,
						}
					: {}),
			});
		}
	}
	return [...byId.values()];
}
