import { describe, expect, it } from 'vitest';
import { gameRefFromPath, isActiveGamePath } from '../src/content/page-match';

describe('Xbox game-route detection', () => {
	it('recognizes legacy xbox.com launch routes', () => {
		expect(isActiveGamePath('/en-US/play/launch/9N872NBW5XG5/call-of-duty')).toBe(true);
	});

	it('recognizes the new play.xbox.com stream routes', () => {
		expect(isActiveGamePath('/stream/9N872NBW5XG5/call-of-duty-modern-warfare-ii')).toBe(true);
	});

	it('does not treat dashboard or preview product routes as active gameplay', () => {
		expect(isActiveGamePath('/')).toBe(false);
		expect(isActiveGamePath('/en-US/play')).toBe(false);
		expect(isActiveGamePath('/gallery/all-games')).toBe(false);
		expect(isActiveGamePath('/products/9N872NBW5XG5/cod')).toBe(false);
	});
});

describe('gameRefFromPath explicit grammars', () => {
	it('accepts only products/stream/play games|launch shapes', () => {
		expect(gameRefFromPath('/products/EA16FC17B360/fc-25')?.productId).toBe('EA16FC17B360');
		expect(gameRefFromPath('/stream/ea16fc17b360')?.productId).toBe('EA16FC17B360');
		expect(gameRefFromPath('/en-US/play/games/fc-25/EA16FC17B360')?.slug).toBe('fc-25');
		expect(gameRefFromPath('/random/EA16FC17B360')).toBe(null);
	});

	it('parses declared legacy /xbox/cloud/play launch and games routes', () => {
		expect(gameRefFromPath('/en-US/xbox/cloud/play/launch/9N872NBW5XG5/call-of-duty')).toEqual({
			productId: '9N872NBW5XG5',
			slug: 'call-of-duty',
		});
		expect(gameRefFromPath('/en-US/xbox/cloud/play/launch/fortnite/BT5P2X999VH2')).toEqual({
			productId: 'BT5P2X999VH2',
			slug: 'fortnite',
		});
		expect(gameRefFromPath('/en-US/xbox/cloud/play/games/forza-horizon-5/9NKX70BBCDRN')).toEqual({
			productId: '9NKX70BBCDRN',
			slug: 'forza-horizon-5',
		});
	});
});
