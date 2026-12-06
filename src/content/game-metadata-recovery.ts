import { normalizeStoreImageUrl } from '../core/game-art';
import { normalizePlayLocale } from '../core/game-locale';
import type { GameImageKind } from '../core/game-surfaces';
import type { GameMetadataCatalogCandidate, SsrGameMetadataRecord } from './game-metadata';
import { parseSsrLoaderData } from './game-metadata';
import { PRODUCT_ID_RE } from './page-match';

export const CANONICAL_HTML_MAX_BYTES = 3 * 1024 * 1024;
export const DISPLAY_CATALOG_MAX_BYTES = 1024 * 1024;

function string(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function positiveNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function cancelBody(body: ReadableStream<Uint8Array> | null): void {
	void body?.cancel().catch(() => undefined);
}

/** Discard response bodies rejected before bounded parsing. */
export function discardRecoveryResponse(response: Response | null | undefined): void {
	cancelBody(response?.body ?? null);
}

/** Read a fetch body with a hard byte ceiling; never use unbounded response.text(). */
export async function readBoundedResponseText(
	response: Response,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<string | null> {
	const declared = Number(response.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > maxBytes) {
		cancelBody(response.body);
		return null;
	}
	if (!response.body || signal?.aborted) {
		if (signal?.aborted) cancelBody(response.body);
		return null;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	let aborted = false;
	let resolveAbort: (() => void) | undefined;
	const abortedRead = new Promise<'aborted'>((resolve) => {
		resolveAbort = () => resolve('aborted');
	});
	const onAbort = (): void => {
		aborted = true;
		resolveAbort?.();
		void reader.cancel().catch(() => undefined);
	};
	signal?.addEventListener('abort', onAbort, { once: true });
	try {
		while (true) {
			const next = await Promise.race([reader.read(), abortedRead]);
			if (next === 'aborted') return null;
			const { done, value } = next;
			if (done) break;
			length += value.byteLength;
			if (length > maxBytes) {
				void reader.cancel().catch(() => undefined);
				return null;
			}
			chunks.push(value);
		}
		const merged = new Uint8Array(length);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return new TextDecoder().decode(merged);
	} catch {
		return null;
	} finally {
		signal?.removeEventListener('abort', onAbort);
		if (aborted) void reader.cancel().catch(() => undefined);
		try {
			reader.releaseLock();
		} catch {
			/* reader already closed */
		}
	}
}

function responseHasType(response: Response, expected: 'html' | 'json'): boolean {
	const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
	if (expected === 'html')
		return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
	return mediaType === 'application/json' || Boolean(mediaType?.endsWith('+json'));
}

export interface SsrHtmlParser {
	parseFromString(
		html: string,
		type: 'text/html',
	): {
		querySelector(selector: string): { textContent: string | null } | null;
	};
}

/** Strictly parse only detached #__SSR_LOADER_DATA__ JSON; scripts never execute. */
export function parseSsrLoaderDataFromHtml(
	html: string,
	parser?: SsrHtmlParser | null,
): readonly SsrGameMetadataRecord[] {
	if (!html || html.length > CANONICAL_HTML_MAX_BYTES) return [];
	const activeParser =
		parser ??
		(typeof DOMParser === 'undefined' ? null : (new DOMParser() as unknown as SsrHtmlParser));
	if (!activeParser) return [];
	try {
		const doc = activeParser.parseFromString(html, 'text/html');
		const script = doc.querySelector('script#__SSR_LOADER_DATA__[type="application/json"]');
		return parseSsrLoaderData(script?.textContent ?? '');
	} catch {
		return [];
	}
}

export function recoveryCandidatesFromSsrRecords(
	records: readonly SsrGameMetadataRecord[],
	productId: string,
	source: 'ssr' | 'catalog',
): { name: string; candidates: readonly GameMetadataCatalogCandidate[] } {
	const exact = records.find((record) => record.storeId === productId);
	if (!exact) return { name: '', candidates: [] };
	const candidates: GameMetadataCatalogCandidate[] = [];
	if (exact.posterUrl) candidates.push({ url: exact.posterUrl, kind: 'poster', source });
	if (exact.tileUrl) candidates.push({ url: exact.tileUrl, kind: 'tile', source });
	if (exact.heroUrl) candidates.push({ url: exact.heroUrl, kind: 'hero', source });
	return { name: exact.productTitle, candidates };
}

export function displayCatalogRequestUrl(productId: string, locale?: string): string | null {
	if (!PRODUCT_ID_RE.test(productId)) return null;
	const normalized = normalizePlayLocale(locale ?? '') ?? 'en-US';
	const parts = normalized.split('-');
	const last = parts.at(-1) ?? '';
	const market = /^[A-Z]{2}$/.test(last) ? last : 'US';
	const languages = (parts.length === 1 ? `${parts[0]}-${market}` : normalized).toLowerCase();
	try {
		const url = new URL('https://displaycatalog.mp.microsoft.com/v7.0/products');
		url.searchParams.set('actionFilter', 'Browse');
		url.searchParams.set('bigIds', productId);
		url.searchParams.set('fieldsTemplate', 'details');
		url.searchParams.set('languages', languages);
		url.searchParams.set('market', market);
		return url.href;
	} catch {
		return null;
	}
}

const CATALOG_IMAGE_PURPOSES = [
	['Poster', 'poster'],
	['BoxArt', 'tile'],
	['FeaturePromotionalSquareArt', 'tile'],
	['SuperHeroArt', 'hero'],
	['TitledHeroArt', 'hero'],
] as const satisfies readonly (readonly [string, GameImageKind])[];

/** Exact-ID, allowlisted DisplayCatalog art parser. Unknown purposes never enter candidates. */
export function parseDisplayCatalogCandidates(
	payload: string,
	productId: string,
	locale?: string,
): { name: string; candidates: readonly GameMetadataCatalogCandidate[] } {
	if (!payload || payload.length > DISPLAY_CATALOG_MAX_BYTES) return { name: '', candidates: [] };
	let json: unknown;
	try {
		json = JSON.parse(payload);
	} catch {
		return { name: '', candidates: [] };
	}
	if (!json || typeof json !== 'object' || Array.isArray(json)) return { name: '', candidates: [] };
	const products = (json as { Products?: unknown }).Products;
	if (!Array.isArray(products)) return { name: '', candidates: [] };
	const product = products.find(
		(value) =>
			value &&
			typeof value === 'object' &&
			!Array.isArray(value) &&
			(value as { ProductId?: unknown }).ProductId === productId,
	);
	if (!product || typeof product !== 'object' || Array.isArray(product)) {
		return { name: '', candidates: [] };
	}
	const properties = (product as { LocalizedProperties?: unknown }).LocalizedProperties;
	if (!Array.isArray(properties)) return { name: '', candidates: [] };
	const localizedRows = properties.filter(
		(value): value is Record<string, unknown> =>
			value !== null && typeof value === 'object' && !Array.isArray(value),
	);
	const requestedLocale = normalizePlayLocale(locale ?? '');
	const localized =
		localizedRows.find(
			(value) =>
				requestedLocale !== undefined &&
				normalizePlayLocale(string(value.Language))?.toLowerCase() ===
					requestedLocale.toLowerCase(),
		) ?? localizedRows[0];
	if (!localized) return { name: '', candidates: [] };
	const images = localized.Images;
	if (!Array.isArray(images)) return { name: string(localized.ProductTitle), candidates: [] };
	const candidates: GameMetadataCatalogCandidate[] = [];
	const seen = new Set<string>();
	for (const [purpose, kind] of CATALOG_IMAGE_PURPOSES) {
		for (const image of images) {
			if (!image || typeof image !== 'object' || Array.isArray(image)) continue;
			const row = image as Record<string, unknown>;
			if (string(row.ImagePurpose) !== purpose) continue;
			const url = normalizeStoreImageUrl(string(row.Uri));
			const key = `${kind}\0${url}`;
			if (!url || seen.has(key)) continue;
			seen.add(key);
			const width = positiveNumber(row.Width);
			const height = positiveNumber(row.Height);
			candidates.push({
				url,
				kind,
				source: 'catalog',
				...(width ? { width } : {}),
				...(height ? { height } : {}),
			});
		}
	}
	return { name: string(localized.ProductTitle), candidates };
}

export function isValidRecoveryResponse(
	response: Response,
	requestUrl: string,
	expectedType: 'html' | 'json',
): boolean {
	if (!response.ok || response.redirected || !responseHasType(response, expectedType)) return false;
	try {
		const request = new URL(requestUrl);
		const actual = new URL(response.url);
		if (expectedType === 'html') {
			return (
				request.protocol === 'https:' &&
				request.hostname === 'play.xbox.com' &&
				request.pathname.startsWith('/products/') &&
				actual.protocol === 'https:' &&
				actual.hostname === 'play.xbox.com' &&
				actual.pathname === request.pathname &&
				actual.search === request.search
			);
		}
		return (
			request.protocol === 'https:' &&
			request.hostname === 'displaycatalog.mp.microsoft.com' &&
			request.pathname === '/v7.0/products' &&
			actual.protocol === 'https:' &&
			actual.hostname === 'displaycatalog.mp.microsoft.com' &&
			actual.pathname === '/v7.0/products' &&
			actual.search === request.search
		);
	} catch {
		return false;
	}
}
