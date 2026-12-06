import { describe, expect, it } from 'vitest';
import {
	buildGameLaunchUrl,
	buildGameMetadataDom,
	buildGameRouteUrl,
	detectGameSurface,
	extractGameMetadataFromDom,
	gameContextFromUrl,
	localeFromXboxPlayPath,
	parseSsrLoaderData,
	titlesAlign,
} from '../src/content/game-metadata';
import {
	coerceSeenGameImageFields,
	mergeSeenGameImageFields,
	normalizeStoreImageUrl,
	seenGameImageImportValid,
	seenGameObservationImageValid,
} from '../src/core/game-art';
import {
	normalizePlayLocale,
	resolvePlayPreviewLocale,
	seenGameLocaleValid,
} from '../src/core/game-locale';
import { isSeenGames } from '../src/core/import-validation';
import { observeSeenGame, normalizeProfilesState } from '../src/core/profiles';
import {
	gameRefFromPath,
	normalizeProductIdSegment,
	safeSlugFromPathSegment,
} from '../src/core/game-route';
import { domFromHtml } from './game-metadata-dom-fixture';
import mortalKombatSsr from './fixtures/mortal-kombat-ssr.json';

const FIFA_ID = 'EA16FC17B360';
const COD_ID = '9N872NBW5XG5';

/** Realistic store URL shape (numeric segments; product id not in path). */
const STORE_REALISTIC = (numericA: string, numericB: string, tag: string) =>
	`//store-images.s-microsoft.com/image/apps.${numericA}.${numericB}.${tag}.png`;

const STORE = (_id: string, tag: string) => STORE_REALISTIC('4.2208', '135776.0', tag);
const HTTPS = (tag: string) =>
	`https://store-images.s-microsoft.com/image/apps.4.2208.135776.0.${tag}.png`;

describe('SSR loader extraction', () => {
	const MK_ID = '9NZM8L9V4K0K';

	it('uses exact StoreId records, dedupes candidates, and prefers SSR poster', () => {
		const records = parseSsrLoaderData(JSON.stringify(mortalKombatSsr));
		const meta = extractGameMetadataFromDom(
			{ title: '', h1Text: 'Mortal Kombat 11', images: [], ogImage: '', ssrRecords: records },
			{ productId: MK_ID },
			'xbox-play',
		);
		expect(meta.name).toBe('Mortal Kombat 11');
		expect(meta.candidates).toEqual([
			expect.objectContaining({
				kind: 'poster',
				source: 'ssr',
				url: expect.stringContaining('1440x2160'),
			}),
			expect.objectContaining({ kind: 'tile', source: 'ssr' }),
			expect.objectContaining({ kind: 'hero', source: 'ssr' }),
		]);
		expect(meta.candidates).toHaveLength(3);
		expect(meta.candidates?.some((candidate) => candidate.url.includes('stale'))).toBe(false);
	});

	it('reads only exact loader script and reparses changed script text', () => {
		let scriptText = JSON.stringify(mortalKombatSsr);
		const doc = {
			title: '',
			images: [],
			querySelectorAll: () => [],
			querySelector(selector: string) {
				if (selector === 'script#__SSR_LOADER_DATA__[type="application/json"]') {
					return { textContent: scriptText };
				}
				return null;
			},
		} as unknown as Document;
		expect(buildGameMetadataDom(doc).ssrRecords).toHaveLength(3);
		scriptText = '{bad';
		expect(buildGameMetadataDom(doc).ssrRecords).toEqual([]);
	});

	it('rejects malformed, oversized, and non-Store SSR URLs', () => {
		expect(parseSsrLoaderData('{bad')).toEqual([]);
		expect(parseSsrLoaderData('x'.repeat(1_000_001))).toEqual([]);
		expect(
			parseSsrLoaderData(
				JSON.stringify({
					json: {
						queries: [
							{ state: { data: { StoreId: MK_ID, Image_Poster: { URL: 'https://evil.test/x' } } } },
						],
					},
				}),
			),
		).toEqual([{ storeId: MK_ID, productTitle: '' }]);
	});

	it('accepts exact-title route-bound DOM background only as landscape hero', () => {
		const hero = extractGameMetadataFromDom(
			{
				title: '',
				h1Text: 'Mortal Kombat 11',
				ogImage: '',
				images: [
					{
						src: HTTPS('background'),
						alt: 'Background',
						routeBound: true,
						titleLinked: true,
						decorativeHint: true,
						naturalWidth: 1920,
						naturalHeight: 1080,
					},
				],
			},
			{ productId: MK_ID },
			'xbox-play',
		);
		expect(hero.image).toEqual({ url: HTTPS('background'), kind: 'hero' });
		const stale = extractGameMetadataFromDom(
			{
				title: '',
				h1Text: 'Mortal Kombat 11',
				ogImage: '',
				images: [
					{
						src: HTTPS('stale-background'),
						alt: 'Background',
						naturalWidth: 1920,
						naturalHeight: 1080,
					},
				],
			},
			{ productId: MK_ID },
			'xbox-play',
		);
		expect(stale.image).toBeNull();
	});
});

describe('detectGameSurface', () => {
	it('classifies www.xbox.com play routes', () => {
		expect(detectGameSurface('https://www.xbox.com/en-US/play')).toBe('xbox-play');
		expect(detectGameSurface('https://www.xbox.com/en-US/play/games/fc-25/EA16FC17B360')).toBe(
			'xbox-play',
		);
	});

	it('classifies play.xbox.com stream routes', () => {
		expect(detectGameSurface('https://play.xbox.com/stream/9N872NBW5XG5/cod')).toBe('play-preview');
	});

	it('rejects unrelated hosts, non-https schemes, and malformed URLs', () => {
		expect(detectGameSurface('https://evil.xbox.com/play')).toBe(null);
		expect(detectGameSurface('https://xbox.com/en-US/play')).toBe(null);
		expect(detectGameSurface('http://www.xbox.com/en-US/play')).toBe(null);
		expect(detectGameSurface('http://play.xbox.com/stream/9N872NBW5XG5/cod')).toBe(null);
		expect(detectGameSurface('not-a-url')).toBe(null);
	});
});

describe('buildGameLaunchUrl', () => {
	it('builds canonical launch URLs on both supported surfaces', () => {
		expect(
			buildGameLaunchUrl('xbox-play', COD_ID, { slug: 'Call Of Duty!', locale: 'en-GB' }),
		).toBe(`https://www.xbox.com/en-GB/play/launch/call-of-duty/${COD_ID}`);
		expect(buildGameLaunchUrl('play-preview', COD_ID, { slug: 'Call Of Duty!' })).toBe(
			`https://play.xbox.com/stream/${COD_ID}/call-of-duty`,
		);
		expect(buildGameLaunchUrl('xbox-play', 'BT5P2X999VH2', { slug: 'fortnite' })).toBe(
			'https://www.xbox.com/en-US/play/launch/fortnite/BT5P2X999VH2',
		);
	});

	it('omits absent slug and never returns product or store routes', () => {
		const xboxPlay = buildGameLaunchUrl('xbox-play', COD_ID, { locale: 'en-US' });
		const preview = buildGameLaunchUrl('play-preview', COD_ID);
		expect(xboxPlay).toBe(`https://www.xbox.com/en-US/play/launch/${COD_ID}`);
		expect(preview).toBe(`https://play.xbox.com/stream/${COD_ID}`);
		for (const url of [xboxPlay, preview]) {
			expect(url).not.toContain('/products/');
			expect(url).not.toContain('/store/');
		}
	});

	it('rejects noncanonical and legacy product IDs', () => {
		for (const productId of ['9n872nbw5xg5', 'GAME-OLD', 'not-an-id']) {
			expect(buildGameLaunchUrl('xbox-play', productId, { slug: 'game' })).toBeNull();
		}
	});
});

describe('buildGameRouteUrl', () => {
	it('builds localized xbox.com game detail and launch URLs', () => {
		expect(
			buildGameRouteUrl('xbox-play', FIFA_ID, { slug: 'ea-sports-fc-25', locale: 'en-GB' }),
		).toBe(`https://www.xbox.com/en-GB/play/games/ea-sports-fc-25/${FIFA_ID}`);
		expect(buildGameRouteUrl('xbox-play', FIFA_ID, { locale: 'en-US' })).toBe(
			`https://www.xbox.com/en-US/play/launch/${FIFA_ID}`,
		);
	});

	it('builds play.xbox.com product URLs with optional slug', () => {
		expect(buildGameRouteUrl('play-preview', COD_ID, { slug: 'call-of-duty' })).toBe(
			`https://play.xbox.com/products/${COD_ID}/call-of-duty`,
		);
		expect(buildGameRouteUrl('play-preview', COD_ID, {})).toBe(
			`https://play.xbox.com/products/${COD_ID}`,
		);
		expect(buildGameRouteUrl('xbox-play', 'bad-id', { slug: 'x' })).toBe(null);
	});

	it('sanitizes slug segments for route construction', () => {
		expect(buildGameRouteUrl('play-preview', COD_ID, { slug: '  Call Of Duty!! ' })).toBe(
			`https://play.xbox.com/products/${COD_ID}/call-of-duty`,
		);
	});
});

describe('normalizeStoreImageUrl', () => {
	it('normalizes protocol-relative store URLs', () => {
		expect(normalizeStoreImageUrl(STORE_REALISTIC('4.2208', '135776.0', 'poster'))).toBe(
			`https://store-images.s-microsoft.com/image/apps.4.2208.135776.0.poster.png`,
		);
	});

	it('rejects non-store hosts, credentials, ports, and empty input', () => {
		expect(normalizeStoreImageUrl('https://cdn.example.com/x.png')).toBe(null);
		expect(
			normalizeStoreImageUrl('https://user:pass@store-images.s-microsoft.com/image/x.png'),
		).toBe(null);
		expect(normalizeStoreImageUrl('https://store-images.s-microsoft.com:8443/image/x.png')).toBe(
			null,
		);
		expect(normalizeStoreImageUrl('http://store-images.s-microsoft.com/image/x.png')).toBe(null);
		expect(normalizeStoreImageUrl('')).toBe(null);
	});
});

describe('extractGameMetadataFromDom — www.xbox.com/play', () => {
	it('prefers poster tied to h1 over carousel and background art', () => {
		// data-associated-product-id / data-role are fixture adapter evidence, not live attrs.
		const html = `
			<title>Play EA SPORTS FC™ 25 | Xbox Cloud Gaming (Beta)</title>
			<h1>EA SPORTS FC™ 25</h1>
			<img src="${STORE(FIFA_ID, 'Background')}" width="1920" height="1080" alt="Background" />
			<img src="${STORE(FIFA_ID, 'gallery-1')}" width="800" height="450" alt="Gallery shot" data-title-linked="false" />
			<img src="${STORE_REALISTIC('9.1', '2.3', 'other-poster')}" width="400" height="600" alt="Other game poster" data-associated-product-id="${COD_ID}" />
			<img src="${STORE_REALISTIC('4.2208', '135776.0', 'box')}" width="300" height="450" alt="Box art" data-role="poster" data-associated-product-id="${FIFA_ID}" data-natural-width="300" data-natural-height="450" />
		`;
		const meta = extractGameMetadataFromDom(domFromHtml(html), { productId: FIFA_ID }, 'xbox-play');
		expect(meta.name).toBe('EA SPORTS FC™ 25');
		expect(meta.image).toEqual({
			url: `https://store-images.s-microsoft.com/image/apps.4.2208.135776.0.box.png`,
			kind: 'poster',
		});
	});

	it('ignores stale COD art left on a FIFA route', () => {
		const html = `
			<title>Play EA SPORTS FC™ 25 | Xbox</title>
			<h1>EA SPORTS FC™ 25</h1>
			<img src="${STORE_REALISTIC('1.2', '3.4', 'stale-poster')}" width="500" height="700" alt="Call of Duty poster" data-associated-product-id="${COD_ID}" data-natural-width="500" data-natural-height="700" />
			<img src="${STORE_REALISTIC('5.6', '7.8', 'tile')}" width="200" height="200" alt="FC tile" data-role="tile" data-associated-product-id="${FIFA_ID}" data-natural-width="200" data-natural-height="200" />
		`;
		const meta = extractGameMetadataFromDom(domFromHtml(html), { productId: FIFA_ID }, 'xbox-play');
		expect(meta.image?.url).toContain('5.6.7.8.tile');
		expect(meta.image?.kind).toBe('tile');
	});
});

describe('extractGameMetadataFromDom — play.xbox.com', () => {
	it('selects portrait title-linked tile when no poster hint', () => {
		const html = `
			<title>Call of Duty | Xbox</title>
			<h1>Call of Duty: Modern Warfare II</h1>
			<img src="${STORE(COD_ID, 'hero')}" width="1200" height="400" alt="Hero banner" />
			<img src="https://assets.play.xbox.com/playxbox/static/media/icon.png" width="64" height="64" alt="logo" />
			<img src="${STORE_REALISTIC('8.9', '0.1', 'stream-tile')}" width="250" height="350" alt="Box art" data-route-bound="true" data-natural-width="250" data-natural-height="350" />
		`;
		const meta = extractGameMetadataFromDom(
			domFromHtml(html),
			{ productId: COD_ID, slug: 'call-of-duty' },
			'play-preview',
		);
		expect(meta.name).toBe('Call of Duty: Modern Warfare II');
		expect(meta.surface).toBe('play-preview');
		expect(meta.image?.kind).toBe('poster');
		expect(meta.image?.url).toContain('8.9.0.1.stream-tile');
	});
});

describe('malformed metadata / no og:image fallback', () => {
	it('returns empty name and no image when DOM lacks usable signals', () => {
		const meta = extractGameMetadataFromDom(
			{ title: 'Xbox Cloud Gaming (Beta)', h1Text: '', images: [], ogImage: '' },
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(meta.name).toBe('');
		expect(meta.image).toBe(null);
	});

	it('never uses og:image even when same-host store URL is present', () => {
		const meta = extractGameMetadataFromDom(
			{
				title: '',
				h1Text: 'EA SPORTS FC™ 25',
				images: [],
				ogImage: HTTPS('stale-og-poster'),
			},
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(meta.image).toBe(null);
	});

	it('does not use og:image from non-store host', () => {
		const meta = extractGameMetadataFromDom(
			{
				title: '',
				h1Text: 'Game',
				images: [],
				ogImage: `https://cdn.example.com/${COD_ID}.png`,
			},
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(meta.image).toBe(null);
	});
});

describe('image provenance and ranking', () => {
	it('uses src when currentSrc is empty and rendered dimensions when natural size is zero', () => {
		const url = STORE_REALISTIC('4.2208', '135776.0', 'rendered-poster');
		const meta = extractGameMetadataFromDom(
			domFromHtml(`
				<h1>EA SPORTS FC™ 25</h1>
				<img src="${url}" data-current-src="" width="240" height="360" alt="EA SPORTS FC 25" data-route-bound="true" data-natural-width="0" data-natural-height="0" />
			`),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(meta.image?.url).toBe(
			`https://store-images.s-microsoft.com/image/apps.4.2208.135776.0.rendered-poster.png`,
		);
		expect(meta.image?.kind).toBe('poster');
	});

	it('accepts route-bound realistic store URL without product id in path', () => {
		const url = STORE_REALISTIC('4.2208', '135776.0', 'box-art');
		const meta = extractGameMetadataFromDom(
			domFromHtml(`
				<h1>EA SPORTS FC™ 25</h1>
				<img src="${url}" width="320" height="480" alt="Box" data-route-bound="true" data-natural-width="320" data-natural-height="480" />
			`),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(meta.image?.url).toBe(
			`https://store-images.s-microsoft.com/image/apps.4.2208.135776.0.box-art.png`,
		);
	});

	it('rejects wrong associatedProductId even when title-linked (adapter evidence)', () => {
		const meta = extractGameMetadataFromDom(
			domFromHtml(`
				<h1>EA SPORTS FC™ 25</h1>
				<img src="${STORE_REALISTIC('1', '2', 'stale')}" width="500" height="700" alt="Call of Duty" data-associated-product-id="${COD_ID}" data-title-linked="true" data-natural-width="500" data-natural-height="700" />
				<img src="${STORE_REALISTIC('3', '4', 'ok')}" width="200" height="200" alt="FC tile" data-associated-product-id="${FIFA_ID}" data-role="tile" data-natural-width="200" data-natural-height="200" />
			`),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(meta.image?.url).toContain('3.4.ok');
	});

	it('rejects unrelated unlinked same-host store image', () => {
		const meta = extractGameMetadataFromDom(
			domFromHtml(`
				<h1>EA SPORTS FC™ 25</h1>
				<img src="${STORE_REALISTIC('9', '9', 'orphan')}" width="800" height="800" alt="Random carousel" data-natural-width="800" data-natural-height="800" />
			`),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(meta.image).toBe(null);
	});

	it('prefers poster over larger tile when both are proven', () => {
		const meta = extractGameMetadataFromDom(
			domFromHtml(`
				<h1>EA SPORTS FC™ 25</h1>
				<img src="${STORE_REALISTIC('1', '1', 'big-tile')}" width="600" height="600" alt="tile" data-role="tile" data-associated-product-id="${FIFA_ID}" data-natural-width="600" data-natural-height="600" />
				<img src="${STORE_REALISTIC('2', '2', 'small-poster')}" width="200" height="300" alt="poster" data-role="poster" data-associated-product-id="${FIFA_ID}" data-natural-width="200" data-natural-height="300" />
			`),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(meta.image?.kind).toBe('poster');
		expect(meta.image?.url).toContain('2.2.small-poster');
	});

	it('classifies square and unknown-dimension images as tile', () => {
		const square = extractGameMetadataFromDom(
			domFromHtml(`
				<h1>EA SPORTS FC™ 25</h1>
				<img src="${STORE_REALISTIC('1', '1', 'sq')}" alt="EA SPORTS FC 25" data-route-bound="true" data-natural-width="256" data-natural-height="256" />
			`),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(square.image?.kind).toBe('tile');

		const unknown = extractGameMetadataFromDom(
			domFromHtml(`
				<h1>EA SPORTS FC™ 25</h1>
				<img src="${STORE_REALISTIC('2', '2', 'unk')}" alt="EA SPORTS FC 25" data-route-bound="true" />
			`),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(unknown.image?.kind).toBe('tile');
	});

	it('uses exact Unicode-normalized title equality only', () => {
		expect(titlesAlign('EA SPORTS FC™ 25', 'EA SPORTS FC 25')).toBe(true);
		expect(titlesAlign('ＣＯＤ：ＭＷⅡ', 'cod:mwii')).toBe(true);
		expect(titlesAlign('コール　オブ　デューティ™', 'コール オブ デューティ')).toBe(true);
		expect(titlesAlign('Киберпанк ２０７７', 'киберпанк 2077')).toBe(true);
		expect(titlesAlign('콜 오브 듀티', '콜-오브-듀티')).toBe(true);
		expect(titlesAlign('Call of Duty', 'EA SPORTS FC 25')).toBe(false);
		expect(titlesAlign('EA SPORTS', 'EA SPORTS FC 25')).toBe(false);
	});

	it('accepts Avatar game title in alt when title-linked, rejects generic Background', () => {
		const AVATAR_ID = '9NBLGGH52XK8';
		const posterUrl = STORE_REALISTIC('4.2208', '135776.0', 'avatar-poster');
		const accepted = extractGameMetadataFromDom(
			domFromHtml(`
				<h1>Avatar: Frontiers of Pandora</h1>
				<img src="${posterUrl}" width="300" height="450" alt="Avatar: Frontiers of Pandora" data-title-linked="true" data-role="poster" data-natural-width="300" data-natural-height="450" />
			`),
			{ productId: AVATAR_ID },
			'xbox-play',
		);
		expect(accepted.image?.url).toContain('avatar-poster');

		const rejected = extractGameMetadataFromDom(
			domFromHtml(`
				<h1>Avatar: Frontiers of Pandora</h1>
				<img src="${STORE(AVATAR_ID, 'Background')}" width="1920" height="1080" alt="Background" data-title-linked="true" data-natural-width="1920" data-natural-height="1080" />
			`),
			{ productId: AVATAR_ID },
			'xbox-play',
		);
		expect(rejected.image).toBe(null);
	});

	it('rejects decorativeHint from fixture adapter even when otherwise proven', () => {
		const meta = extractGameMetadataFromDom(
			domFromHtml(`
				<h1>EA SPORTS FC™ 25</h1>
				<img src="${STORE_REALISTIC('1', '2', 'deco')}" width="500" height="700" alt="EA SPORTS FC 25" data-title-linked="true" data-decorative-hint="true" data-natural-width="500" data-natural-height="700" />
				<img src="${STORE_REALISTIC('3', '4', 'ok')}" width="200" height="200" alt="tile" data-associated-product-id="${FIFA_ID}" data-role="tile" data-natural-width="200" data-natural-height="200" />
			`),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(meta.image?.url).toContain('3.4.ok');
	});
});

describe('gameRefFromPath + locale route grammars', () => {
	it('parses preview /products and /stream with optional slug', () => {
		expect(gameRefFromPath(`/products/${FIFA_ID}`)).toEqual({ productId: FIFA_ID, slug: '' });
		expect(gameRefFromPath(`/products/${FIFA_ID}/fc-25`)).toEqual({
			productId: FIFA_ID,
			slug: 'fc-25',
		});
		expect(gameRefFromPath(`/stream/${COD_ID}/call-of-duty`)).toEqual({
			productId: COD_ID,
			slug: 'call-of-duty',
		});
	});

	it('parses legacy localized and root /play/games|launch', () => {
		expect(gameRefFromPath(`/en-US/play/games/fc-25/${FIFA_ID}`)).toEqual({
			productId: FIFA_ID,
			slug: 'fc-25',
		});
		expect(gameRefFromPath(`/play/launch/${COD_ID}`)).toEqual({ productId: COD_ID, slug: '' });
		expect(gameRefFromPath(`/play/launch/${COD_ID}/cod`)).toEqual({
			productId: COD_ID,
			slug: 'cod',
		});
		// Observed Xbox SPA launch order: slug then id.
		expect(gameRefFromPath(`/en-US/play/launch/fortnite/${COD_ID}`)).toEqual({
			productId: COD_ID,
			slug: 'fortnite',
		});
	});

	it('parses /xbox/cloud/play launch and games under locale', () => {
		expect(gameRefFromPath(`/en-US/xbox/cloud/play/launch/${COD_ID}/call-of-duty`)).toEqual({
			productId: COD_ID,
			slug: 'call-of-duty',
		});
		expect(gameRefFromPath(`/en-US/xbox/cloud/play/launch/fortnite/${COD_ID}`)).toEqual({
			productId: COD_ID,
			slug: 'fortnite',
		});
		expect(gameRefFromPath(`/en-US/xbox/cloud/play/games/fc-25/${FIFA_ID}`)).toEqual({
			productId: FIFA_ID,
			slug: 'fc-25',
		});
	});

	it('normalizes lowercase product ids to uppercase', () => {
		expect(normalizeProductIdSegment('ea16fc17b360')).toBe(FIFA_ID);
		expect(gameRefFromPath(`/stream/ea16fc17b360/cod`)).toEqual({
			productId: FIFA_ID,
			slug: 'cod',
		});
	});

	it('rejects arbitrary routes and extra segments', () => {
		expect(gameRefFromPath(`/gallery/${FIFA_ID}/x`)).toBe(null);
		expect(gameRefFromPath(`/foo/bar/${FIFA_ID}`)).toBe(null);
		expect(gameRefFromPath(`/products/${FIFA_ID}/slug/extra`)).toBe(null);
		expect(gameRefFromPath(`/en-US/play/games/fc-25/${FIFA_ID}/extra`)).toBe(null);
	});

	it('omits unsafe slug segments without rewriting them', () => {
		expect(safeSlugFromPathSegment('ok-slug')).toBe('ok-slug');
		expect(safeSlugFromPathSegment('bad slug')).toBe('');
		expect(safeSlugFromPathSegment('你好')).toBe('');
		expect(gameRefFromPath(`/products/${FIFA_ID}/bad%20slug`)).toEqual({
			productId: FIFA_ID,
			slug: '',
		});
	});

	it('normalizes locale case-insensitively via shared helper', () => {
		expect(normalizePlayLocale('en-us')).toBe('en-US');
		expect(normalizePlayLocale('EN-gb')).toBe('en-GB');
		expect(resolvePlayPreviewLocale(undefined, 'en-gb', 'fr-FR')).toBe('en-GB');
		expect(resolvePlayPreviewLocale(undefined, '', 'fr-fr')).toBe('fr-FR');
		expect(resolvePlayPreviewLocale(undefined, 'invalid', 'also-invalid')).toBe('en-US');
		expect(localeFromXboxPlayPath('/en-us/play/games/x/id')).toBe('en-US');
		expect(
			gameContextFromUrl(`https://www.xbox.com/en-us/play/games/fc-25/${FIFA_ID}`),
		).toMatchObject({
			surface: 'xbox-play',
			productId: FIFA_ID,
			slug: 'fc-25',
			locale: 'en-US',
		});
	});
});

describe('gameContextFromUrl', () => {
	it('binds locale and ids from play and xbox routes', () => {
		expect(
			gameContextFromUrl(`https://www.xbox.com/en-US/play/games/fc-25/${FIFA_ID}`),
		).toMatchObject({
			surface: 'xbox-play',
			productId: FIFA_ID,
			slug: 'fc-25',
			locale: 'en-US',
		});
		expect(localeFromXboxPlayPath('/en-US/play/games/x/id')).toBe('en-US');
		expect(gameContextFromUrl(`https://play.xbox.com/stream/${COD_ID}/cod`)).toMatchObject({
			surface: 'play-preview',
			productId: COD_ID,
		});
		expect(gameContextFromUrl(`https://play.xbox.com/products/${COD_ID}`)).toMatchObject({
			surface: 'play-preview',
			productId: COD_ID,
		});
		expect(
			gameContextFromUrl(`https://play.xbox.com/zh-hans-cn/game-hub/${COD_ID}/call-of-duty`),
		).toMatchObject({
			surface: 'play-preview',
			productId: COD_ID,
			slug: 'call-of-duty',
			locale: 'zh-Hans-CN',
		});
	});
});

describe('atomic imageUrl/imageKind merge', () => {
	const poster = HTTPS('poster');
	const tile = HTTPS('tile');
	const hero = HTTPS('hero');
	const other = HTTPS('other');

	it('poster replaces any existing art', () => {
		expect(
			mergeSeenGameImageFields(
				{ imageUrl: tile, imageKind: 'tile' },
				{ imageUrl: poster, imageKind: 'poster' },
			),
		).toEqual({ imageUrl: poster, imageKind: 'poster' });
	});

	it('tile fills missing and replaces tile, never known poster', () => {
		expect(mergeSeenGameImageFields(undefined, { imageUrl: tile, imageKind: 'tile' })).toEqual({
			imageUrl: tile,
			imageKind: 'tile',
		});
		expect(
			mergeSeenGameImageFields(
				{ imageUrl: HTTPS('old-tile'), imageKind: 'tile' },
				{ imageUrl: tile, imageKind: 'tile' },
			),
		).toEqual({ imageUrl: tile, imageKind: 'tile' });
		expect(
			mergeSeenGameImageFields(
				{ imageUrl: poster, imageKind: 'poster' },
				{ imageUrl: tile, imageKind: 'tile' },
			),
		).toEqual({ imageUrl: poster, imageKind: 'poster' });
	});

	it('hero fills legacy art but never downgrades tile/poster', () => {
		expect(mergeSeenGameImageFields(undefined, { imageUrl: hero, imageKind: 'hero' })).toEqual({
			imageUrl: hero,
			imageKind: 'hero',
		});
		expect(
			mergeSeenGameImageFields(
				{ imageUrl: hero, imageKind: 'hero' },
				{ imageUrl: tile, imageKind: 'tile' },
			),
		).toEqual({ imageUrl: tile, imageKind: 'tile' });
		expect(
			mergeSeenGameImageFields(
				{ imageUrl: tile, imageKind: 'tile' },
				{ imageUrl: hero, imageKind: 'hero' },
			),
		).toEqual({ imageUrl: tile, imageKind: 'tile' });
		expect(
			mergeSeenGameImageFields(
				{ imageUrl: poster, imageKind: 'poster' },
				{ imageUrl: hero, imageKind: 'hero' },
			),
		).toEqual({ imageUrl: poster, imageKind: 'poster' });
	});

	it('unclassified URL never downgrades classified art or inherits its kind', () => {
		expect(
			mergeSeenGameImageFields({ imageUrl: poster, imageKind: 'poster' }, { imageUrl: other }),
		).toEqual({ imageUrl: poster, imageKind: 'poster' });
		expect(mergeSeenGameImageFields({ imageUrl: poster }, { imageUrl: other })).toEqual({
			imageUrl: other,
		});
		expect(
			mergeSeenGameImageFields({ imageUrl: poster, imageKind: 'poster' }, { imageUrl: poster }),
		).toEqual({ imageUrl: poster, imageKind: 'poster' });
	});

	it('imageKind without URL is ignored; coerce drops orphan kind', () => {
		expect(
			mergeSeenGameImageFields({ imageUrl: poster, imageKind: 'poster' }, { imageKind: 'tile' }),
		).toEqual({ imageUrl: poster, imageKind: 'poster' });
		expect(coerceSeenGameImageFields(undefined, 'poster')).toEqual({});
		expect(coerceSeenGameImageFields(poster, 'poster')).toEqual({
			imageUrl: poster,
			imageKind: 'poster',
		});
	});
});

describe('import/mutation image + locale validation', () => {
	it('imported image URLs require trusted Store URLs, while observations may be untrusted', () => {
		expect(
			seenGameImageImportValid({
				imageUrl: HTTPS('box'),
				imageKind: 'poster',
			}),
		).toBe(true);
		expect(seenGameImageImportValid({ imageKind: 'poster' })).toBe(false);
		expect(seenGameImageImportValid({ imageUrl: 'https://cdn.example.com/x.png' })).toBe(false);
		expect(seenGameImageImportValid({ imageUrl: '' })).toBe(false);
		expect(
			seenGameObservationImageValid({
				imageKind: 'tile',
				imageUrl: HTTPS('t'),
			}),
		).toBe(true);
		expect(seenGameObservationImageValid({ imageKind: 'tile' })).toBe(false);
		expect(seenGameObservationImageValid({ imageUrl: 'https://cdn.example.com/og.png' })).toBe(
			true,
		);
		expect(seenGameObservationImageValid({ imageUrl: HTTPS('legacy') })).toBe(true);
	});

	it('accepts normalized locales only', () => {
		expect(seenGameLocaleValid({ locale: 'en-US' })).toBe(true);
		expect(seenGameLocaleValid({ locale: 'en-us' })).toBe(true);
		expect(seenGameLocaleValid({ locale: 'not-a-locale' })).toBe(false);
		expect(seenGameLocaleValid({ locale: 'EN-gb' })).toBe(true);
		expect(seenGameLocaleValid({ locale: 'en_US' })).toBe(false);
		expect(seenGameLocaleValid({ locale: 'english' })).toBe(false);
	});

	it('isSeenGames rejects orphan imageKind and invalid locale', () => {
		expect(
			isSeenGames({
				GAME1: { name: 'Halo', slug: 'halo', lastSeen: 1 },
			}),
		).toBe(true);
		expect(
			isSeenGames({
				GAME1: {
					name: 'Halo',
					slug: 'halo',
					lastSeen: 1,
					imageUrl: HTTPS('box'),
					imageKind: 'poster',
					locale: 'en-US',
				},
			}),
		).toBe(true);
		expect(
			isSeenGames({
				GAME1: {
					name: 'Halo',
					slug: 'halo',
					lastSeen: 1,
					imageUrl: 'https://cdn.example.com/legacy.png',
				},
			}),
		).toBe(false);
		expect(
			isSeenGames({
				GAME1: { name: 'Halo', slug: 'halo', lastSeen: 1, imageKind: 'poster' },
			}),
		).toBe(false);
		expect(
			isSeenGames({
				GAME1: { name: 'Halo', slug: 'halo', lastSeen: 1, locale: 'nope' },
			}),
		).toBe(false);
	});
});

describe('observeSeenGame compatibility', () => {
	it('merges optional surface, imageKind, and locale on observations', () => {
		let state = normalizeProfilesState(undefined);
		state = observeSeenGame(state, FIFA_ID, {
			name: 'FC 25',
			slug: 'fc-25',
			imageUrl: normalizeStoreImageUrl(STORE(FIFA_ID, 'box'))!,
			surface: 'xbox-play',
			imageKind: 'poster',
			locale: 'en-us',
			touchLastSeen: true,
		});
		expect(state.seenGames[FIFA_ID]).toMatchObject({
			surface: 'xbox-play',
			imageKind: 'poster',
			locale: 'en-US',
		});
	});

	it('applies poster-outranks-tile through observeSeenGame', () => {
		let state = normalizeProfilesState(undefined);
		state = observeSeenGame(state, FIFA_ID, {
			imageUrl: HTTPS('tile'),
			imageKind: 'tile',
			touchLastSeen: true,
		});
		state = observeSeenGame(state, FIFA_ID, {
			imageUrl: HTTPS('poster'),
			imageKind: 'poster',
			touchLastSeen: false,
		});
		expect(state.seenGames[FIFA_ID]).toMatchObject({
			imageUrl: HTTPS('poster'),
			imageKind: 'poster',
		});
		state = observeSeenGame(state, FIFA_ID, {
			imageUrl: HTTPS('later-tile'),
			imageKind: 'tile',
			touchLastSeen: false,
		});
		expect(state.seenGames[FIFA_ID]).toMatchObject({
			imageUrl: HTTPS('poster'),
			imageKind: 'poster',
		});
	});

	it('drops orphan imageKind and foreign imageUrl on normalize', () => {
		const state = normalizeProfilesState({
			seenGames: {
				GAME1: {
					name: 'Halo',
					slug: 'halo',
					lastSeen: 1,
					imageKind: 'poster',
					imageUrl: 'https://cdn.example.com/x.png',
					locale: 'en-us',
				},
			},
		});
		expect(state.seenGames.GAME1).toEqual({
			name: 'Halo',
			slug: 'halo',
			lastSeen: 1,
			locale: 'en-US',
		});
	});

	it('legacy observation with unsafe imageUrl persists name/touch; image omitted after merge', () => {
		const before = Date.now();
		let state = normalizeProfilesState(undefined);
		state = observeSeenGame(state, FIFA_ID, {
			name: 'FC 25',
			slug: 'fc-25',
			imageUrl: 'https://cdn.example.com/og-art.png',
			touchLastSeen: true,
		});
		expect(state.seenGames[FIFA_ID]).toMatchObject({ name: 'FC 25', slug: 'fc-25' });
		expect(state.seenGames[FIFA_ID].lastSeen).toBeGreaterThanOrEqual(before);
		expect(state.seenGames[FIFA_ID]).not.toHaveProperty('imageUrl');
		expect(state.seenGames[FIFA_ID]).not.toHaveProperty('imageKind');
	});

	it('falls back to document.title when h1 is absent and matches art-suffixed alt text', () => {
		expect(titlesAlign('Fortnite Box Art', 'Fortnite')).toBe(true);
		expect(
			titlesAlign('Call of Duty: Modern Warfare II Poster', 'Call of Duty®: Modern Warfare® II'),
		).toBe(true);
		expect(normalizeStoreImageUrl('https://images-eds-ssl.xboxlive.com/image?url=abc')).toBe(
			'https://images-eds-ssl.xboxlive.com/image?url=abc',
		);

		const meta = extractGameMetadataFromDom(
			{
				title: 'Play Call of Duty®: Modern Warfare® II | Xbox Cloud Gaming (Beta)',
				h1Text: '',
				ogImage: '',
				images: [
					{
						src: HTTPS('cod-poster'),
						alt: 'Call of Duty: Modern Warfare II Box Art',
						posterHint: true,
						naturalWidth: 200,
						naturalHeight: 300,
						complete: true,
					},
				],
			},
			{ productId: COD_ID },
			'xbox-play',
		);
		expect(meta.name).toBe('Call of Duty®: Modern Warfare® II');
		expect(meta.image).toEqual({ url: HTTPS('cod-poster'), kind: 'poster' });

		const streamMeta = extractGameMetadataFromDom(
			{
				title: 'Game stream | Play XBOX',
				h1Text: '',
				applicationLabel: 'Game Stream for Fortnite',
				ogImage: '',
				images: [],
			},
			{ productId: 'BT5P2X999VH2' },
			'play-preview',
		);
		expect(streamMeta.name).toBe('Fortnite');
	});
});
