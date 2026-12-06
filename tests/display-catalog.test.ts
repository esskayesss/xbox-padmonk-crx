import { describe, expect, it, vi } from 'vitest';
import {
	catalogMarketAndLanguage,
	fetchDisplayCatalogMetadata,
	parseDisplayCatalogResponse,
} from '../src/shared/display-catalog';

const FORTNITE = 'BT5P2X999VH2';
const COD = '9N872NBW5XG5';

describe('display-catalog', () => {
	it('derives market and language from BCP-47 locales with US fallback', () => {
		expect(catalogMarketAndLanguage('en-GB')).toEqual({ market: 'GB', languages: 'en-gb' });
		expect(catalogMarketAndLanguage('pt_BR')).toEqual({ market: 'BR', languages: 'pt-br' });
		expect(catalogMarketAndLanguage('en')).toEqual({ market: 'US', languages: 'en-us' });
		expect(catalogMarketAndLanguage(undefined)).toEqual({ market: 'US', languages: 'en-us' });
	});

	it('parses official title and prefers Poster over BoxArt/Tile/Hero while rejecting foreign hosts', () => {
		const parsed = parseDisplayCatalogResponse({
			Products: [
				{
					ProductId: FORTNITE,
					LocalizedProperties: [
						{
							ProductTitle: 'Fortnite',
							Images: [
								{
									ImagePurpose: 'SuperHeroArt',
									Uri: '//store-images.s-microsoft.com/image/apps.hero',
									Width: 1920,
									Height: 1080,
								},
								{
									ImagePurpose: 'Poster',
									Uri: 'https://evil.example.com/poster.png',
									Width: 720,
									Height: 1080,
								},
								{
									ImagePurpose: 'Poster',
									Uri: '//store-images.s-microsoft.com/image/apps.poster-small',
									Width: 200,
									Height: 300,
								},
								{
									ImagePurpose: 'Poster',
									Uri: '//store-images.s-microsoft.com/image/apps.poster-large',
									Width: 720,
									Height: 1080,
								},
							],
						},
					],
				},
				{
					ProductId: COD,
					LocalizedProperties: [
						{
							ProductTitle: 'Call of Duty®: Modern Warfare® II',
							Images: [
								{
									ImagePurpose: 'BoxArt',
									Uri: '//store-images.s-microsoft.com/image/apps.box',
									Width: 584,
									Height: 584,
								},
							],
						},
					],
				},
			],
		});

		expect(parsed.get(FORTNITE)).toEqual({
			productId: FORTNITE,
			name: 'Fortnite',
			imageUrl: 'https://store-images.s-microsoft.com/image/apps.poster-large',
			imageKind: 'poster',
		});
		expect(parsed.get(COD)).toEqual({
			productId: COD,
			name: 'Call of Duty®: Modern Warfare® II',
			imageUrl: 'https://store-images.s-microsoft.com/image/apps.box',
			imageKind: 'tile',
		});
	});

	it('fetches batched valid IDs with credentials omitted and degrades cleanly on network failure', async () => {
		const fetchImpl = vi.fn(async () => ({
			ok: true,
			json: async () => ({
				Products: [
					{
						ProductId: FORTNITE,
						LocalizedProperties: [
							{
								ProductTitle: 'Fortnite',
								Images: [
									{
										ImagePurpose: 'Poster',
										Uri: '//store-images.s-microsoft.com/image/apps.fn',
										Width: 720,
										Height: 1080,
									},
								],
							},
						],
					},
				],
			}),
		})) as unknown as typeof fetch;

		const map = await fetchDisplayCatalogMetadata(['invalid', FORTNITE, FORTNITE.toLowerCase()], {
			locale: 'en-US',
			fetchImpl,
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(fetchImpl).toHaveBeenCalledWith(
			`https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds=${FORTNITE}&market=US&languages=en-us`,
			expect.objectContaining({ method: 'GET', credentials: 'omit' }),
		);
		expect(map.get(FORTNITE)?.name).toBe('Fortnite');

		const failingFetch = vi.fn(async () => {
			throw new Error('offline');
		}) as unknown as typeof fetch;
		const empty = await fetchDisplayCatalogMetadata([FORTNITE], { fetchImpl: failingFetch });
		expect(empty.size).toBe(0);
	});
});
