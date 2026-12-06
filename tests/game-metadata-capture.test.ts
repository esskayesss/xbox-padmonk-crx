import { describe, expect, it, vi } from 'vitest';
import {
	GameMetadataCapture,
	imageDimensionsValid,
	observationChangesMetadata,
	seenGameMetadataComplete,
	type CaptureRoute,
	type MetadataCaptureOptions,
} from '../src/content/game-metadata-capture';
import { extractGameMetadataFromDom, isBoilerplateTitle } from '../src/content/game-metadata';
import type { GameMetadataDom, GameMetadataDomImage } from '../src/content/game-metadata';
import {
	mergeSeenGameObservation,
	type SeenGame,
	type SeenGameObservation,
} from '../src/core/profiles';

const HALO = '9NP1P1WFS0LB';
const FORZA = '9NKX70BBCDRN';
const art = (tag: string) =>
	`https://store-images.s-microsoft.com/image/apps.4.2208.135776.0.${tag}.png`;

function poster(name: string, tag = 'poster', w = 200, h = 300): GameMetadataDomImage {
	return {
		src: art(tag),
		alt: name,
		titleLinked: true,
		routeBound: true,
		posterHint: true,
		naturalWidth: w,
		naturalHeight: h,
		complete: true,
	};
}

function dom(h1Text: string, images: GameMetadataDomImage[] = []): GameMetadataDom {
	return { title: '', h1Text, images, ogImage: '' };
}

function route(
	productId = HALO,
	pathname = `/play/games/halo-infinite/${productId}`,
): CaptureRoute {
	return { productId, pathname, surface: 'xbox-play', slug: 'halo-infinite', locale: 'en-US' };
}

interface Timer {
	cb: () => void;
	delay: number;
	cancelled: boolean;
}

function harness(overrides: Partial<MetadataCaptureOptions> = {}) {
	const store: Record<string, SeenGame> = {};
	const commits: Array<{ productId: string; observation: SeenGameObservation }> = [];
	const timers: Timer[] = [];
	let observerCallback: (() => void) | null = null;
	let observers = 0;
	let liveRoute: CaptureRoute | null = null;
	let page = dom('');
	let clock = 0;
	const options: MetadataCaptureOptions = {
		document: { documentElement: {} } as unknown as Document,
		read: async (id) => store[id],
		commit: async (productId, observation) => {
			commits.push({ productId, observation });
			store[productId] = mergeSeenGameObservation(store[productId], observation, ++clock);
			return true;
		},
		isRouteLive: (r) => liveRoute?.pathname === r.pathname,
		buildDom: vi.fn(() => page),
		loadImage: async () => null,
		observe: (_target, cb) => {
			observers++;
			observerCallback = cb;
			return {
				disconnect: () => {
					observerCallback = null;
				},
			};
		},
		schedule: (cb, delay) => {
			const timer = { cb, delay, cancelled: false };
			timers.push(timer);
			return timer;
		},
		cancel: (timer) => {
			(timer as Timer).cancelled = true;
		},
		now: () => 0,
		...overrides,
	};
	const capture = new GameMetadataCapture(options);
	return {
		capture,
		store,
		commits,
		timers,
		options,
		get observers() {
			return observers;
		},
		get observing() {
			return observerCallback !== null;
		},
		mutate() {
			observerCallback?.();
		},
		setPage(next: GameMetadataDom) {
			page = next;
		},
		enter(r: CaptureRoute) {
			liveRoute = r;
			capture.enter(r);
		},
		leave() {
			liveRoute = null;
		},
		async flushTimers() {
			for (const timer of [...timers]) {
				if (!timer.cancelled) {
					timer.cancelled = true;
					timer.cb();
				}
			}
			await capture.whenIdle();
		},
	};
}

describe('GameMetadataCapture', () => {
	it('touches lastSeen once and stops after committing name + poster', async () => {
		const h = harness();
		h.setPage(dom('Halo Infinite', [poster('Halo Infinite')]));
		h.enter(route());
		await h.capture.whenIdle();

		expect(h.commits).toHaveLength(1);
		expect(h.commits[0].observation).toEqual({
			slug: 'halo-infinite',
			surface: 'xbox-play',
			locale: 'en-US',
			name: 'Halo Infinite',
			imageUrl: art('poster'),
			imageKind: 'poster',
			touchLastSeen: true,
		});
		expect(h.observers).toBe(0);

		// Same-route re-resolve never touches again.
		h.capture.enter(route());
		await h.capture.whenIdle();
		expect(h.commits).toHaveLength(1);
	});

	it('does one passive pass without observing and upserts changed posters on revisit', async () => {
		const h = harness();
		h.store[HALO] = {
			name: 'Halo Infinite',
			slug: 'halo-infinite',
			lastSeen: 1,
			imageUrl: art('poster'),
			imageKind: 'poster',
		};
		h.setPage(dom('Halo Infinite', [poster('Halo Infinite', 'poster-v2')]));
		h.enter(route());
		await h.capture.whenIdle();

		expect(h.options.buildDom).toHaveBeenCalledTimes(1);
		expect(h.observers).toBe(0);
		expect(h.store[HALO]).toMatchObject({
			name: 'Halo Infinite',
			imageUrl: art('poster-v2'),
			imageKind: 'poster',
		});
	});

	it('watches the DOM until late poster art renders, then disconnects', async () => {
		const h = harness();
		h.setPage(dom('Halo Infinite'));
		h.enter(route());
		await h.capture.whenIdle();
		expect(h.commits).toHaveLength(1);
		expect(h.observing).toBe(true);

		h.setPage(dom('Halo Infinite', [poster('Halo Infinite')]));
		h.mutate();
		await h.flushTimers();

		expect(h.commits).toHaveLength(2);
		expect(h.commits[1].observation).toMatchObject({
			imageKind: 'poster',
			touchLastSeen: false,
		});
		expect(h.observing).toBe(false);
	});

	it('stops watching at the hard deadline even without art', async () => {
		const h = harness({ fallbackDelaysMs: [] });
		h.setPage(dom('Halo Infinite'));
		h.enter(route());
		await h.capture.whenIdle();
		expect(h.observing).toBe(true);
		const deadline = h.timers.find((t) => t.delay === 15_000);
		expect(deadline).toBeDefined();
		deadline!.cb();
		expect(h.observing).toBe(false);
	});

	it('ignores boilerplate headings as game names', async () => {
		expect(isBoilerplateTitle('Xbox Cloud Gaming (Beta)')).toBe(true);
		expect(isBoilerplateTitle('  Library ')).toBe(true);
		expect(isBoilerplateTitle('Halo Infinite')).toBe(false);
		expect(extractGameMetadataFromDom(dom('Play'), { productId: HALO }, 'xbox-play').name).toBe('');

		const h = harness();
		h.setPage(dom('Xbox Cloud Gaming'));
		h.enter(route());
		await h.capture.whenIdle();
		expect(h.commits[0].observation.name).toBeUndefined();
	});

	it('treats the previous game header as stale paint during SPA transitions', async () => {
		let now = 0;
		const h = harness({ now: () => now });
		h.setPage(dom('Halo Infinite', [poster('Halo Infinite')]));
		h.enter(route());
		await h.capture.whenIdle();

		// Navigate to Forza while Halo's header is still painted.
		h.enter(route(FORZA, `/play/games/forza/${FORZA}`));
		await h.capture.whenIdle();
		const forza = h.commits.filter((c) => c.productId === FORZA);
		expect(forza).toHaveLength(1);
		expect(forza[0].observation.name).toBeUndefined();
		expect(forza[0].observation.imageUrl).toBeUndefined();

		// Real Forza header arrives.
		now = 500;
		h.setPage(dom('Forza Horizon 5', [poster('Forza Horizon 5', 'forza')]));
		h.mutate();
		await h.flushTimers();
		expect(h.store[FORZA]).toMatchObject({ name: 'Forza Horizon 5', imageKind: 'poster' });
	});

	it('does not poison the next game when leaving an already-complete game', async () => {
		const h = harness();
		h.store[HALO] = {
			name: 'Halo Infinite',
			slug: 'halo-infinite',
			lastSeen: 1,
			imageUrl: art('poster'),
			imageKind: 'poster',
		};
		h.setPage(dom('Halo Infinite', [poster('Halo Infinite')]));
		h.enter(route());
		await h.capture.whenIdle();
		expect(h.observers).toBe(0);

		// SPA nav to Forza while Halo's header and poster are still painted.
		h.enter(route(FORZA, `/play/games/forza/${FORZA}`));
		await h.capture.whenIdle();
		const forza = h.commits.filter((c) => c.productId === FORZA);
		expect(forza).toHaveLength(1);
		expect(forza[0].observation.name).toBeUndefined();
		expect(forza[0].observation.imageUrl).toBeUndefined();
		expect(h.store[FORZA]?.name).toBe('');
	});

	it('never commits after leaving the route or cancel()', async () => {
		const commit = vi.fn(async () => true);
		const h = harness({ commit });
		h.setPage(dom('Halo Infinite'));
		h.leave();
		h.capture.enter(route());
		await h.capture.whenIdle();
		expect(commit).not.toHaveBeenCalled();

		h.enter(route());
		await h.capture.whenIdle();
		expect(commit).toHaveBeenCalledTimes(1);
		h.capture.cancel();
		expect(h.observing).toBe(false);
		h.mutate();
		await h.flushTimers();
		expect(commit).toHaveBeenCalledTimes(1);
	});

	it('keeps the lastSeen touch pending after a failed commit and retries', async () => {
		const commit = vi
			.fn<MetadataCaptureOptions['commit']>()
			.mockResolvedValueOnce(false)
			.mockResolvedValue(true);
		const h = harness({ commit });
		h.setPage(dom('Halo Infinite'));
		h.enter(route());
		await h.capture.whenIdle();
		expect(h.observing).toBe(true);
		h.mutate();
		await h.flushTimers();
		expect(commit.mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(commit.mock.calls[0][1].touchLastSeen).toBe(true);
		expect(commit.mock.calls[1][1].touchLastSeen).toBe(true);
		expect(commit.mock.calls.slice(2).every((call) => !call[1].touchLastSeen)).toBe(true);
	});

	it('verifies unloaded art dimensions before accepting a kind', async () => {
		const loadImage = vi.fn(async () => ({ width: 1920, height: 1080 }));
		const h = harness({ loadImage });
		const unloaded = { ...poster('Halo Infinite'), complete: false };
		delete unloaded.naturalWidth;
		delete unloaded.naturalHeight;
		h.setPage(dom('Halo Infinite', [unloaded]));
		h.enter(route());
		await h.capture.whenIdle();
		expect(loadImage).toHaveBeenCalledWith(art('poster'), expect.any(AbortSignal));
		expect(h.commits[0].observation.imageUrl).toBeUndefined();
	});
});

describe('capture helpers', () => {
	it('defines completeness as name + poster art', () => {
		expect(seenGameMetadataComplete(undefined)).toBe(false);
		expect(seenGameMetadataComplete({ name: 'X', slug: '', lastSeen: 0 })).toBe(false);
		expect(
			seenGameMetadataComplete({
				name: 'X',
				slug: '',
				lastSeen: 0,
				imageUrl: art('t'),
				imageKind: 'tile',
			}),
		).toBe(false);
		expect(
			seenGameMetadataComplete({
				name: 'X',
				slug: '',
				lastSeen: 0,
				imageUrl: art('p'),
				imageKind: 'poster',
			}),
		).toBe(true);
	});

	it('validates image ratios per kind', () => {
		expect(imageDimensionsValid('poster', 200, 300)).toBe(true);
		expect(imageDimensionsValid('poster', 300, 300)).toBe(false);
		expect(imageDimensionsValid('tile', 300, 300)).toBe(true);
		expect(imageDimensionsValid('hero', 1920, 1080)).toBe(true);
		expect(imageDimensionsValid('hero', 0, 0)).toBe(false);
	});

	it('detects metadata-only changes ignoring lastSeen', () => {
		const existing: SeenGame = { name: 'Halo', slug: 'halo', lastSeen: 5, surface: 'xbox-play' };
		expect(observationChangesMetadata(existing, { surface: 'xbox-play' })).toBe(false);
		expect(observationChangesMetadata(existing, { name: 'Halo Infinite' })).toBe(true);
		expect(observationChangesMetadata(undefined, {})).toBe(false);
		expect(observationChangesMetadata(undefined, { surface: 'play-preview' })).toBe(true);
	});

	it('uses primed clicked-card name and poster on launch pages lacking DOM art', async () => {
		const h = harness({
			loadImage: async (url) => (url === art('card-poster') ? { width: 200, height: 300 } : null),
		});
		h.capture.prime(HALO, {
			name: 'Halo Infinite',
			imageUrl: art('card-poster'),
			imageKind: 'poster',
		});
		h.setPage(dom(''));
		h.enter(route(HALO, `/en-US/play/launch/halo-infinite/${HALO}`));
		await h.capture.whenIdle();

		expect(h.store[HALO]).toMatchObject({
			name: 'Halo Infinite',
			imageUrl: art('card-poster'),
			imageKind: 'poster',
		});
	});

	it('classifies primed square catalog tiles from their actual loaded ratio', async () => {
		const h = harness({
			loadImage: async (url) => (url === art('card-square') ? { width: 1080, height: 1080 } : null),
		});
		h.capture.prime(FORZA, {
			name: 'Forza Horizon 5',
			imageUrl: art('card-square'),
			imageKind: 'poster',
		});
		h.setPage(dom(''));
		h.enter(route(FORZA, `/stream/${FORZA}/forza-horizon-5`));
		await h.capture.whenIdle();

		expect(h.store[FORZA]).toMatchObject({
			name: 'Forza Horizon 5',
			imageUrl: art('card-square'),
			imageKind: 'tile',
		});
	});
});
