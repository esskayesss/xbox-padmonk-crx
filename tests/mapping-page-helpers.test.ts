import { describe, expect, it } from 'vitest';
import {
	gameDetailsUrl,
	gameLaunchUrl,
	isRefreshableGameId,
	refreshUiStateFromResult,
	summarizeBulkRefreshResults,
} from '../src/options/mapping-page-helpers';
import { invalidateRefreshEntry } from '../src/options/mapping-page-refresh';

const PRODUCT_ID = '9N872NBW5XG5';
const game = {
	name: 'Call of Duty',
	slug: 'call-of-duty',
	lastSeen: 1,
};

describe('mapping row helpers', () => {
	it('uses first stable refresh attempt and never generates a launch link', () => {
		const xboxPlay = gameDetailsUrl(PRODUCT_ID, { ...game, surface: 'xbox-play', locale: 'en-US' });
		const preview = gameDetailsUrl(PRODUCT_ID, { ...game, surface: 'play-preview' });
		const noSlug = gameDetailsUrl(PRODUCT_ID, { ...game, slug: '', surface: 'xbox-play' });

		expect(xboxPlay).toBe('https://www.xbox.com/en-US/play/games/call-of-duty/9N872NBW5XG5');
		expect(preview).toBe('https://play.xbox.com/products/9N872NBW5XG5/call-of-duty');
		expect(noSlug).toBe('https://play.xbox.com/products/9N872NBW5XG5');
		for (const url of [xboxPlay, preview, noSlug]) expect(url).not.toContain('/play/launch/');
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
		expect(isRefreshableGameId('GAME-OLD')).toBe(false);
		expect(gameDetailsUrl('GAME-OLD', game)).toBeNull();
		expect(gameLaunchUrl('GAME-OLD', game)).toBeNull();
	});

	it('maps every refresh result to visible row state', () => {
		expect(refreshUiStateFromResult({ status: 'updated', changed: ['cover'] })).toBe('updated');
		expect(refreshUiStateFromResult({ status: 'current' })).toBe('current');
		expect(refreshUiStateFromResult({ status: 'no-cover' })).toBe('no-cover');
		expect(refreshUiStateFromResult({ status: 'timeout', message: 'Timed out' })).toBe('timeout');
		expect(refreshUiStateFromResult({ status: 'failed', message: 'Failed' })).toBe('failed');
	});

	it('summarizes fulfilled, failed, and cancelled bulk refresh terminal states', () => {
		expect(
			summarizeBulkRefreshResults([
				{ status: 'fulfilled', value: { status: 'updated', changed: ['cover'] } },
				{ status: 'fulfilled', value: { status: 'current' } },
				{ status: 'fulfilled', value: { status: 'no-cover' } },
				{ status: 'fulfilled', value: { status: 'timeout', message: 'timed out' } },
				{ status: 'rejected', reason: new Error('network') },
				{ status: 'cancelled' },
			]),
		).toEqual({ updated: 1, current: 1, noCover: 1, failed: 2, cancelled: 1 });
	});

	it('invalidates completion token and removes visible state for removed games', () => {
		const next = invalidateRefreshEntry(
			{ game: 4, other: 2 },
			{ game: 'refreshing', other: 'updated' },
			'game',
		);

		expect(next).toEqual({
			refreshGenerations: { game: 5, other: 2 },
			refreshStates: { other: 'updated' },
		});
	});
});
