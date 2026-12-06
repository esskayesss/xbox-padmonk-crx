import { describe, expect, it } from 'vitest';
import {
	displayCatalogRequestUrl,
	isValidRecoveryResponse,
	parseDisplayCatalogCandidates,
	parseSsrLoaderDataFromHtml,
	readBoundedResponseText,
	recoveryCandidatesFromSsrRecords,
	type SsrHtmlParser,
} from '../src/content/game-metadata-recovery';

const ID = '9N872NBW5XG5';
const NEXT_ID = 'EA16FC17B360';
const store = (name: string) => `//store-images.s-microsoft.com/image/apps.1.2.${name}.png`;

describe('DisplayCatalog recovery parser', () => {
	it('uses exact ID, known purposes, trusted URIs, and stable poster-first order', () => {
		const parsed = parseDisplayCatalogCandidates(
			JSON.stringify({
				Products: [
					{ ProductId: 'EA16FC17B360', LocalizedProperties: [] },
					{
						ProductId: ID,
						LocalizedProperties: [
							{
								Language: 'en-US',
								ProductTitle: 'Game',
								Images: [
									{ ImagePurpose: 'Screenshot', Uri: store('shot'), Width: 1920, Height: 1080 },
									{ ImagePurpose: 'Poster', Uri: store('poster'), Width: 300, Height: 450 },
									{ ImagePurpose: 'BoxArt', Uri: store('tile'), Width: 600, Height: 600 },
									{ ImagePurpose: 'SuperHeroArt', Uri: 'https://evil.test/hero' },
								],
							},
						],
					},
				],
			}),
			ID,
		);
		expect(parsed.name).toBe('Game');
		expect(parsed.candidates).toEqual([
			expect.objectContaining({ kind: 'poster', url: `https:${store('poster')}` }),
			expect.objectContaining({ kind: 'tile', url: `https:${store('tile')}` }),
		]);
	});

	it('prefers requested normalized locale, otherwise first valid response row', () => {
		const payload = JSON.stringify({
			Products: [
				{
					ProductId: ID,
					LocalizedProperties: [
						{
							Language: 'fr-FR',
							ProductTitle: 'French game',
							Images: [{ ImagePurpose: 'Poster', Uri: store('fr-poster') }],
						},
						{
							Language: 'EN-us',
							ProductTitle: 'English game',
							Images: [{ ImagePurpose: 'Poster', Uri: store('en-poster') }],
						},
					],
				},
			],
		});
		expect(parseDisplayCatalogCandidates(payload, ID, 'en-US')).toMatchObject({
			name: 'English game',
			candidates: [{ url: `https:${store('en-poster')}`, kind: 'poster' }],
		});
		expect(parseDisplayCatalogCandidates(payload, ID, 'de-DE')).toMatchObject({
			name: 'French game',
			candidates: [{ url: `https:${store('fr-poster')}`, kind: 'poster' }],
		});
	});

	it('preserves all trusted candidates in purpose and response order', () => {
		const parsed = parseDisplayCatalogCandidates(
			JSON.stringify({
				Products: [
					{
						ProductId: ID,
						LocalizedProperties: [
							{
								Images: [
									{ ImagePurpose: 'TitledHeroArt', Uri: store('titled') },
									{ ImagePurpose: 'BoxArt', Uri: store('box-first') },
									{ ImagePurpose: 'Poster', Uri: store('poster') },
									{ ImagePurpose: 'FeaturePromotionalSquareArt', Uri: store('feature') },
									{ ImagePurpose: 'BoxArt', Uri: store('box-second') },
									{ ImagePurpose: 'SuperHeroArt', Uri: store('super') },
									{ ImagePurpose: 'BoxArt', Uri: store('box-first') },
								],
							},
						],
					},
				],
			}),
			ID,
		);
		expect(parsed.candidates.map(({ kind, url }) => [kind, url])).toEqual([
			['poster', `https:${store('poster')}`],
			['tile', `https:${store('box-first')}`],
			['tile', `https:${store('box-second')}`],
			['tile', `https:${store('feature')}`],
			['hero', `https:${store('super')}`],
			['hero', `https:${store('titled')}`],
		]);
	});

	it('builds normalized locale and market query', () => {
		try {
			const localeUrl = displayCatalogRequestUrl(ID, 'en-gb');
			const fallbackUrl = displayCatalogRequestUrl(ID);
			expect(localeUrl).toBeTruthy();
			expect(fallbackUrl).toBeTruthy();
			if (!localeUrl || !fallbackUrl) throw new Error('catalog request URL missing');
			const url = new URL(localeUrl);
			expect(Object.fromEntries(url.searchParams)).toMatchObject({
				actionFilter: 'Browse',
				bigIds: ID,
				fieldsTemplate: 'details',
				languages: 'en-gb',
				market: 'GB',
			});
			expect(new URL(fallbackUrl).searchParams.get('market')).toBe('US');

			const scriptLocale = new URL(displayCatalogRequestUrl(ID, 'zh-hans-cn')!);
			expect(Object.fromEntries(scriptLocale.searchParams)).toMatchObject({
				languages: 'zh-hans-cn',
				market: 'CN',
			});
			const numericLocale = new URL(displayCatalogRequestUrl(ID, 'es-419')!);
			expect(Object.fromEntries(numericLocale.searchParams)).toMatchObject({
				languages: 'es-419',
				market: 'US',
			});
		} catch (error) {
			throw new Error(`catalog request URL invalid: ${String(error)}`);
		}
	});

	it('caps streamed oversized response before decode', async () => {
		let cancelled = false;
		const response = new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(new Uint8Array(9));
				},
				cancel() {
					cancelled = true;
				},
			}),
			{ headers: { 'content-type': 'application/json' } },
		);
		expect(await readBoundedResponseText(response, 8)).toBeNull();
		expect(cancelled).toBe(true);
	});
});

function htmlParser(text: string | null, selector?: { value?: string }): SsrHtmlParser {
	return {
		parseFromString(_html, type) {
			expect(type).toBe('text/html');
			return {
				querySelector(value) {
					if (selector) selector.value = value;
					return value === 'script#__SSR_LOADER_DATA__[type="application/json"]'
						? { textContent: text }
						: null;
				},
			};
		},
	};
}

function loader(records: unknown[]): string {
	return JSON.stringify({ json: { queries: records.map((data) => ({ state: { data } })) } });
}

describe('canonical HTML parser', () => {
	it('uses exact detached selector/type and recovers only exact StoreId', () => {
		const selector: { value?: string } = {};
		const records = parseSsrLoaderDataFromHtml(
			'<html>ignored</html>',
			htmlParser(
				loader([
					{ StoreId: NEXT_ID, ProductTitle: 'Wrong', Image_Poster: { URL: store('wrong') } },
					{ StoreId: ID, ProductTitle: 'Right', Image_Poster: { URL: store('exact') } },
				]),
				selector,
			),
		);
		expect(selector.value).toBe('script#__SSR_LOADER_DATA__[type="application/json"]');
		expect(recoveryCandidatesFromSsrRecords(records, ID, 'ssr')).toEqual({
			name: 'Right',
			candidates: [{ url: `https:${store('exact')}`, kind: 'poster', source: 'ssr' }],
		});
	});

	it('rejects wrong script/type and malformed JSON', () => {
		const wrongType: SsrHtmlParser = {
			parseFromString: () => ({ querySelector: () => null }),
		};
		expect(parseSsrLoaderDataFromHtml('<script type="text/json">x</script>', wrongType)).toEqual(
			[],
		);
		expect(parseSsrLoaderDataFromHtml('<script>{</script>', htmlParser('{'))).toEqual([]);
	});
});

function response(url: string, body: BodyInit | null, init: ResponseInit): Response {
	const value = new Response(body, init);
	Object.defineProperty(value, 'url', { value: url });
	return value;
}

describe('bounded response and recovery response validation', () => {
	it('cancels declared oversize body and pending reader on signal abort', async () => {
		let declaredCancelled = false;
		const declared = new Response(
			new ReadableStream({
				cancel() {
					declaredCancelled = true;
				},
			}),
			{ headers: { 'content-length': '9' } },
		);
		expect(await readBoundedResponseText(declared, 8)).toBeNull();
		expect(declaredCancelled).toBe(true);

		let abortedCancelled = false;
		const controller = new AbortController();
		const pending = new Response(
			new ReadableStream({
				cancel() {
					abortedCancelled = true;
				},
			}),
		);
		const reading = readBoundedResponseText(pending, 8, controller.signal);
		controller.abort();
		expect(await reading).toBeNull();
		expect(abortedCancelled).toBe(true);
	});

	it('requires exact hardcoded host/path, response URL, non-redirect, and expected media type', () => {
		const canonical = `https://play.xbox.com/products/${ID}/game`;
		const catalog = displayCatalogRequestUrl(ID);
		expect(catalog).toBeTruthy();
		if (!catalog) throw new Error('catalog request URL missing');
		expect(
			isValidRecoveryResponse(
				response(canonical, '', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
				canonical,
				'html',
			),
		).toBe(true);
		expect(
			isValidRecoveryResponse(
				response(catalog, '{}', { headers: { 'content-type': 'application/problem+json' } }),
				catalog,
				'json',
			),
		).toBe(true);
		expect(
			isValidRecoveryResponse(
				response('https://evil.test/products/x', '', { headers: { 'content-type': 'text/html' } }),
				canonical,
				'html',
			),
		).toBe(false);
		expect(
			isValidRecoveryResponse(
				response('https://displaycatalog.mp.microsoft.com/v7.0/other', '{}', {
					headers: { 'content-type': 'application/json' },
				}),
				catalog,
				'json',
			),
		).toBe(false);
		expect(
			isValidRecoveryResponse(
				response(canonical, '', { status: 500, headers: { 'content-type': 'text/html' } }),
				canonical,
				'html',
			),
		).toBe(false);
		expect(
			isValidRecoveryResponse(
				response(canonical, '', { headers: { 'content-type': 'text/plain' } }),
				canonical,
				'html',
			),
		).toBe(false);
	});

	it('safely rejects malformed, wrong-ID, unknown-purpose, and untrusted catalog values', () => {
		expect(parseDisplayCatalogCandidates('{', ID).candidates).toEqual([]);
		expect(
			parseDisplayCatalogCandidates(JSON.stringify({ Products: [{ ProductId: NEXT_ID }] }), ID)
				.candidates,
		).toEqual([]);
		expect(
			parseDisplayCatalogCandidates(
				JSON.stringify({
					Products: [
						{
							ProductId: ID,
							LocalizedProperties: [
								{
									Images: [
										{ ImagePurpose: 'Unknown', Uri: store('unknown') },
										{ ImagePurpose: 'Poster', Uri: 'https://evil.test/poster' },
									],
								},
							],
						},
					],
				}),
				ID,
			).candidates,
		).toEqual([]);
	});
});
