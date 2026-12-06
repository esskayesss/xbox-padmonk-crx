import { describe, expect, it } from 'vitest';
import { gameDetailsUrl, gameLaunchUrl } from '../src/options/mapping-page-helpers';

const PRODUCT_ID = '9N872NBW5XG5';
const game = {
	name: 'Call of Duty',
	slug: 'call-of-duty',
	lastSeen: 1,
};

describe('mapping row helpers', () => {
	it('builds stable detail links and never a launch link', () => {
		const xboxPlay = gameDetailsUrl(PRODUCT_ID, { ...game, surface: 'xbox-play', locale: 'en-US' });
		const preview = gameDetailsUrl(PRODUCT_ID, { ...game, surface: 'play-preview' });
		const noSlug = gameDetailsUrl(PRODUCT_ID, { ...game, slug: '', surface: 'xbox-play' });
		const junkSlug = gameDetailsUrl(PRODUCT_ID, { ...game, slug: '!!!', surface: 'xbox-play' });

		expect(xboxPlay).toBe('https://www.xbox.com/en-US/play/games/call-of-duty/9N872NBW5XG5');
		expect(preview).toBe('https://play.xbox.com/products/9N872NBW5XG5/call-of-duty');
		expect(noSlug).toBe('https://play.xbox.com/products/9N872NBW5XG5');
		expect(junkSlug).toBe('https://play.xbox.com/products/9N872NBW5XG5');
		for (const url of [xboxPlay, preview, noSlug, junkSlug]) {
			expect(url).not.toContain('/play/launch/');
		}
	});

	it('keeps percent-encoded localized slugs routable', () => {
		const slug = encodeURIComponent('フォートナイト');
		expect(
			gameDetailsUrl(PRODUCT_ID, { ...game, slug, surface: 'xbox-play', locale: 'ja-JP' }),
		).toBe(`https://www.xbox.com/ja-JP/play/games/${slug}/9N872NBW5XG5`);
	});

	it('builds stable xbox launch URLs even for preview-stored games', () => {
		expect(
			gameLaunchUrl(PRODUCT_ID, {
				...game,
				surface: 'play-preview',
				locale: 'fr-FR',
			}),
		).toBe('https://www.xbox.com/fr-FR/play/launch/call-of-duty/9N872NBW5XG5');
		expect(gameLaunchUrl(PRODUCT_ID, game)).toBe(
			'https://www.xbox.com/en-US/play/launch/call-of-duty/9N872NBW5XG5',
		);
	});

	it('keeps imported legacy game keys removable-only', () => {
		expect(gameDetailsUrl('GAME-OLD', game)).toBeNull();
		expect(gameLaunchUrl('GAME-OLD', game)).toBeNull();
	});
});
