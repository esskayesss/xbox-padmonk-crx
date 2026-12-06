// Microsoft Store Display Catalog lookup (public, unauthenticated, CORS-enabled).
//
// Maps permanent 12-char Xbox product IDs to official ProductTitle and Poster/
// BoxArt/Tile/Hero store-images.s-microsoft.com URLs without requiring extra
// manifest host_permissions. Used as an authoritative enricher/fallback behind
// passive DOM capture so direct /stream/ launches and older seenGames entries
// always get official titles and fresh posters.

import { normalizeStoreImageUrl } from '../core/game-art';
import { normalizeProductIdSegment, PRODUCT_ID_RE } from '../core/game-route';
import type { GameImageKind } from '../core/game-surfaces';

const DISPLAY_CATALOG_ENDPOINT = 'https://displaycatalog.mp.microsoft.com/v7.0/products';
const MAX_BATCH_IDS = 20;
const DEFAULT_TIMEOUT_MS = 5_000;

export interface DisplayCatalogEntry {
	productId: string;
	name?: string;
	imageUrl?: string;
	imageKind?: GameImageKind;
}

const IMAGE_PURPOSE_RANK: Readonly<Record<string, { rank: number; kind: GameImageKind }>> = {
	poster: { rank: 5, kind: 'poster' },
	boxart: { rank: 4, kind: 'tile' },
	tile: { rank: 3, kind: 'tile' },
	featurepromotionalsquareart: { rank: 2, kind: 'tile' },
	titledheroart: { rank: 1, kind: 'hero' },
	superheroart: { rank: 0, kind: 'hero' },
};

/** Derive Display Catalog market + languages query params from a BCP-47 locale. */
export function catalogMarketAndLanguage(locale?: string): { market: string; languages: string } {
	const raw = (locale ?? '').trim().replace(/_/g, '-');
	const match = /^([a-z]{2,3})-([a-z]{2})$/i.exec(raw);
	if (match) {
		return {
			market: match[2].toUpperCase(),
			languages: `${match[1].toLowerCase()}-${match[2].toLowerCase()}`,
		};
	}
	return { market: 'US', languages: 'en-us' };
}

/** Strictly parse a Display Catalog v7.0 response into validated Store entries. */
export function parseDisplayCatalogResponse(payload: unknown): Map<string, DisplayCatalogEntry> {
	const result = new Map<string, DisplayCatalogEntry>();
	if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return result;
	const products = (payload as Record<string, unknown>).Products;
	if (!Array.isArray(products)) return result;

	for (const product of products) {
		if (typeof product !== 'object' || product === null || Array.isArray(product)) continue;
		const prod = product as Record<string, unknown>;
		const productId =
			typeof prod.ProductId === 'string' ? normalizeProductIdSegment(prod.ProductId) : null;
		if (!productId) continue;

		const localized = Array.isArray(prod.LocalizedProperties) ? prod.LocalizedProperties[0] : null;
		if (typeof localized !== 'object' || localized === null || Array.isArray(localized)) continue;
		const loc = localized as Record<string, unknown>;
		const rawTitle = typeof loc.ProductTitle === 'string' ? loc.ProductTitle.trim() : '';
		const name = rawTitle || undefined;

		let bestImage: { url: string; kind: GameImageKind; rank: number; area: number } | null = null;
		if (Array.isArray(loc.Images)) {
			for (const rawImg of loc.Images) {
				if (typeof rawImg !== 'object' || rawImg === null || Array.isArray(rawImg)) continue;
				const img = rawImg as Record<string, unknown>;
				const purpose =
					typeof img.ImagePurpose === 'string' ? img.ImagePurpose.trim().toLowerCase() : '';
				const spec = IMAGE_PURPOSE_RANK[purpose];
				if (!spec) continue;
				const url = typeof img.Uri === 'string' ? normalizeStoreImageUrl(img.Uri) : null;
				if (!url) continue;
				const w = typeof img.Width === 'number' && Number.isFinite(img.Width) ? img.Width : 0;
				const h = typeof img.Height === 'number' && Number.isFinite(img.Height) ? img.Height : 0;
				const area = w * h;
				if (
					!bestImage ||
					spec.rank > bestImage.rank ||
					(spec.rank === bestImage.rank && area > bestImage.area)
				) {
					bestImage = { url, kind: spec.kind, rank: spec.rank, area };
				}
			}
		}

		if (!name && !bestImage) continue;
		result.set(productId, {
			productId,
			...(name ? { name } : {}),
			...(bestImage ? { imageUrl: bestImage.url, imageKind: bestImage.kind } : {}),
		});
	}
	return result;
}

export interface FetchDisplayCatalogOptions {
	locale?: string;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}

/**
 * Fetch official title + cover metadata for up to 20 Xbox product IDs.
 * Never throws; returns an empty map on network, timeout, or parse failure.
 */
export async function fetchDisplayCatalogMetadata(
	productIds: readonly string[],
	options: FetchDisplayCatalogOptions = {},
): Promise<Map<string, DisplayCatalogEntry>> {
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	if (typeof fetchImpl !== 'function') return new Map();

	const ids: string[] = [];
	const seen = new Set<string>();
	for (const raw of productIds) {
		const id = normalizeProductIdSegment(raw);
		if (!id || !PRODUCT_ID_RE.test(id) || seen.has(id)) continue;
		seen.add(id);
		ids.push(id);
		if (ids.length >= MAX_BATCH_IDS) break;
	}
	if (ids.length === 0) return new Map();

	const { market, languages } = catalogMarketAndLanguage(options.locale);
	const url = `${DISPLAY_CATALOG_ENDPOINT}?bigIds=${encodeURIComponent(ids.join(','))}&market=${encodeURIComponent(market)}&languages=${encodeURIComponent(languages)}`;

	const controller = typeof AbortController === 'function' ? new AbortController() : null;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
	try {
		const response = await fetchImpl(url, {
			method: 'GET',
			credentials: 'omit',
			...(controller ? { signal: controller.signal } : {}),
		});
		if (!response.ok) return new Map();
		const json: unknown = await response.json();
		return parseDisplayCatalogResponse(json);
	} catch {
		return new Map();
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
