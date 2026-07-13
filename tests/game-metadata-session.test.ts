import { describe, expect, it, vi } from 'vitest';
import {
	canonicalImageFingerprintUrl,
	GameMetadataSession,
	metadataIdentityFingerprint,
	metadataSampleMatchesLiveRoute,
	observationChangesMetadata,
	observationFromSample,
	type MetadataSample,
	type MetadataSessionCompleteInfo,
} from '../src/content/game-metadata-session';
import {
	buildGameMetadataDom,
	extractGameMetadataFromDom,
	type GameMetadataDom,
	type GameMetadataDomImage,
} from '../src/content/game-metadata';
import { mergeSeenGameImageFields } from '../src/core/game-art';
import mortalKombatSsr from './fixtures/mortal-kombat-ssr.json';
import {
	mergeSeenGameObservation,
	normalizeProfilesState,
	observeSeenGame,
	type SeenGame,
} from '../src/core/profiles';

const FIFA_ID = 'EA16FC17B360';
const COD_ID = '9N872NBW5XG5';
const MK_ID = '9NZM8L9V4K0K';
const HTTPS = (tag: string) =>
	`https://store-images.s-microsoft.com/image/apps.4.2208.135776.0.${tag}.png`;

function img(
	partial: Partial<GameMetadataDomImage> & Pick<GameMetadataDomImage, 'src'>,
): GameMetadataDomImage {
	return {
		alt: '',
		...((partial.naturalWidth ?? 0) > 0 && (partial.naturalHeight ?? 0) > 0
			? { complete: true }
			: {}),
		...partial,
	};
}

function sampleFrom(
	overrides: Partial<MetadataSample> & Pick<MetadataSample, 'productId' | 'surface'>,
): MetadataSample {
	return {
		generation: 1,
		pathname: `/play/games/x/${overrides.productId}`,
		slug: '',
		extracted: { name: '', surface: overrides.surface, locale: undefined, image: null },
		...overrides,
	};
}

type ScheduledJob = { delay: number; cb: () => void; id: number };

function makeScheduler() {
	const scheduled: ScheduledJob[] = [];
	let nextId = 1;
	const cancelled = new Set<number>();
	return {
		scheduled,
		cancelled,
		schedule: (cb: () => void, delay: number) => {
			const id = nextId++;
			scheduled.push({ delay, cb, id });
			return id;
		},
		cancel: (timer: unknown) => {
			cancelled.add(timer as number);
		},
		runAll(): void {
			for (const job of [...scheduled]) {
				if (!cancelled.has(job.id)) job.cb();
			}
		},
		runDelay(delay: number): void {
			for (const job of [...scheduled]) {
				if (job.delay === delay && !cancelled.has(job.id)) job.cb();
			}
		},
	};
}

describe('mergeTrustedName / mergeTrustedSlug', () => {
	it('trusted surface name replaces even when shorter', () => {
		const existing: SeenGame = {
			name: 'Call of Duty: Modern Warfare II Long Title',
			slug: 'cod',
			lastSeen: 1,
			surface: 'xbox-play',
		};
		const merged = mergeSeenGameObservation(
			existing,
			{ name: 'EA SPORTS FC 25', slug: 'fc-25', surface: 'xbox-play', touchLastSeen: false },
			2,
		);
		expect(merged).toMatchObject({ name: 'EA SPORTS FC 25', slug: 'fc-25' });
	});

	it('legacy observations without surface keep richer-name behavior', () => {
		const existing: SeenGame = {
			name: 'Call of Duty: Modern Warfare II',
			slug: 'call-of-duty-modern-warfare-ii',
			lastSeen: 1,
		};
		const merged = mergeSeenGameObservation(
			existing,
			{ name: 'COD', slug: 'cod', touchLastSeen: false },
			2,
		);
		expect(merged).toMatchObject({
			name: 'Call of Duty: Modern Warfare II',
			slug: 'call-of-duty-modern-warfare-ii',
		});
	});

	it('empty incoming name preserves existing (title/slug must not overwrite)', () => {
		const existing: SeenGame = {
			name: 'EA SPORTS FC 25',
			slug: 'fc-25',
			lastSeen: 1,
			surface: 'xbox-play',
		};
		expect(
			mergeSeenGameObservation(
				existing,
				{ name: '', surface: 'xbox-play', touchLastSeen: false },
				2,
			).name,
		).toBe('EA SPORTS FC 25');
		expect(
			mergeSeenGameObservation(existing, { surface: 'xbox-play', touchLastSeen: false }, 2).name,
		).toBe('EA SPORTS FC 25');
	});
});

describe('observationChangesMetadata + atomic image merge', () => {
	it('detects poster repair of wrong legacy cover', () => {
		const existing: SeenGame = {
			name: 'FC 25',
			slug: 'fc-25',
			lastSeen: 1,
			imageUrl: HTTPS('cod-stale'),
		};
		expect(
			observationChangesMetadata(existing, {
				imageUrl: HTTPS('fifa-poster'),
				imageKind: 'poster',
				surface: 'xbox-play',
			}),
		).toBe(true);
	});

	it('poster not downgraded by tile observation (no change)', () => {
		const existing: SeenGame = {
			name: 'FC 25',
			slug: 'fc-25',
			lastSeen: 1,
			imageUrl: HTTPS('poster'),
			imageKind: 'poster',
			surface: 'xbox-play',
		};
		const merged = mergeSeenGameImageFields(existing, {
			imageUrl: HTTPS('tile'),
			imageKind: 'tile',
		});
		expect(merged).toEqual({ imageUrl: HTTPS('poster'), imageKind: 'poster' });
		expect(
			observationChangesMetadata(existing, {
				name: 'FC 25',
				slug: 'fc-25',
				imageUrl: HTTPS('tile'),
				imageKind: 'tile',
				surface: 'xbox-play',
			}),
		).toBe(false);
	});

	it('unchanged metadata reports no change', () => {
		const existing: SeenGame = {
			name: 'FC 25',
			slug: 'fc-25',
			lastSeen: 1,
			imageUrl: HTTPS('poster'),
			imageKind: 'poster',
			surface: 'xbox-play',
			locale: 'en-US',
		};
		expect(
			observationChangesMetadata(existing, {
				name: 'FC 25',
				slug: 'fc-25',
				imageUrl: HTTPS('poster'),
				imageKind: 'poster',
				surface: 'xbox-play',
				locale: 'en-US',
			}),
		).toBe(false);
	});

	it('empty capture preserves existing image (no change)', () => {
		const existing: SeenGame = {
			name: 'FC 25',
			slug: 'fc-25',
			lastSeen: 1,
			imageUrl: HTTPS('poster'),
			imageKind: 'poster',
			surface: 'xbox-play',
		};
		expect(
			observationChangesMetadata(existing, {
				name: 'FC 25',
				slug: 'fc-25',
				surface: 'xbox-play',
			}),
		).toBe(false);
	});
});

describe('observeSeenGame trusted name policy', () => {
	it('uses same core merge result as no-op prediction', () => {
		const existing: SeenGame = {
			name: 'Long legacy game name',
			slug: 'legacy-title',
			lastSeen: 1,
			imageUrl: HTTPS('tile'),
			imageKind: 'tile',
			surface: 'play-preview',
		};
		const observation = {
			name: 'Short trusted name',
			slug: 'trusted-title',
			imageUrl: HTTPS('poster'),
			imageKind: 'poster' as const,
			surface: 'xbox-play' as const,
			locale: 'ja-JP',
			touchLastSeen: false,
		};
		const expected = mergeSeenGameObservation(existing, observation, 99);
		let state = normalizeProfilesState({ seenGames: { [FIFA_ID]: existing } });
		state = observeSeenGame(state, FIFA_ID, observation);
		expect(state.seenGames[FIFA_ID]).toEqual(expected);
		expect(observationChangesMetadata(existing, observation)).toBe(true);
	});

	it('trusted h1 name replaces obsolete longer name', () => {
		let state = normalizeProfilesState(undefined);
		state = observeSeenGame(state, FIFA_ID, {
			name: 'Call of Duty: Modern Warfare II Wrong',
			slug: 'wrong',
			imageUrl: HTTPS('cod'),
			touchLastSeen: true,
		});
		state = observeSeenGame(state, FIFA_ID, {
			name: 'FC 25',
			slug: 'fc-25',
			surface: 'xbox-play',
			imageUrl: HTTPS('fifa-poster'),
			imageKind: 'poster',
			touchLastSeen: false,
		});
		expect(state.seenGames[FIFA_ID]).toMatchObject({
			name: 'FC 25',
			slug: 'fc-25',
			imageUrl: HTTPS('fifa-poster'),
			imageKind: 'poster',
			surface: 'xbox-play',
		});
	});

	it('title-only / slug-only observations do not overwrite existing h1 name', () => {
		let state = normalizeProfilesState(undefined);
		state = observeSeenGame(state, FIFA_ID, {
			name: 'EA SPORTS FC 25',
			slug: 'fc-25',
			surface: 'xbox-play',
			touchLastSeen: true,
		});
		// Empty name (title/slug-only extract) preserves prior trusted h1.
		state = observeSeenGame(state, FIFA_ID, {
			slug: 'fc-25-slug-only',
			surface: 'xbox-play',
			touchLastSeen: false,
		});
		expect(state.seenGames[FIFA_ID].name).toBe('EA SPORTS FC 25');
		expect(state.seenGames[FIFA_ID].slug).toBe('fc-25-slug-only');
	});
});

describe('metadataSampleMatchesLiveRoute', () => {
	it('requires both pathname and productId to match live stamp', () => {
		const sample = { pathname: `/play/games/fc/${FIFA_ID}`, productId: FIFA_ID };
		expect(metadataSampleMatchesLiveRoute(sample, sample.pathname, FIFA_ID)).toBe(true);
		expect(metadataSampleMatchesLiveRoute(sample, `/play/launch/${COD_ID}`, FIFA_ID)).toBe(false);
		expect(metadataSampleMatchesLiveRoute(sample, sample.pathname, COD_ID)).toBe(false);
		expect(metadataSampleMatchesLiveRoute(sample, sample.pathname, null)).toBe(false);
	});

	it('blocks combining current path with old product id', () => {
		// Live path is FIFA but sample still carries COD — must reject.
		expect(
			metadataSampleMatchesLiveRoute(
				{ pathname: `/play/launch/${COD_ID}`, productId: COD_ID },
				`/play/games/fc/${FIFA_ID}`,
				FIFA_ID,
			),
		).toBe(false);
	});
});

describe('canonicalImageFingerprintUrl', () => {
	it('strips query and fragment for http(s) store URLs', () => {
		const base = HTTPS('cod-poster');
		expect(canonicalImageFingerprintUrl(`${base}?w=320`)).toBe(`${base}`);
		expect(canonicalImageFingerprintUrl(`${base}?w=640&format=webp#thumb`)).toBe(`${base}`);
	});

	it('metadataIdentityFingerprint treats responsive query variants as same art', () => {
		const base = HTTPS('cod-poster');
		const a = metadataIdentityFingerprint(COD_ID, 'cod', `${base}?w=320`);
		const b = metadataIdentityFingerprint(COD_ID, 'cod', `${base}?w=640`);
		expect(a).toBe(b);
		const c = metadataIdentityFingerprint(COD_ID, 'cod', HTTPS('other-art'));
		expect(a).not.toBe(c);
	});
});

describe('GameMetadataSession generation + sampling', () => {
	it('old generation callback after nav never fires onSample for cancelled route', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		let dom: GameMetadataDom = {
			title: '',
			h1Text: 'Call of Duty',
			images: [
				img({
					src: HTTPS('cod-poster'),
					alt: 'Call of Duty',
					routeBound: true,
					naturalWidth: 300,
					naturalHeight: 450,
					posterHint: true,
				}),
			],
			ogImage: '',
		};

		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => dom,
			onSample: (s) => {
				samples.push(s);
				return true;
			},
			fallbackDelaysMs: [100, 200],
			maxDurationMs: 500,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		const gen1 = session.enterRoute({
			pathname: `/play/launch/${COD_ID}`,
			productId: COD_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(samples).toHaveLength(1);
		expect(samples[0].productId).toBe(COD_ID);

		// Navigate to FIFA before delayed COD callbacks run.
		dom = {
			title: '',
			h1Text: 'EA SPORTS FC 25',
			images: [
				img({
					src: HTTPS('cod-poster'),
					alt: 'Call of Duty',
					routeBound: true,
					naturalWidth: 500,
					naturalHeight: 700,
					posterHint: true,
				}),
				img({
					src: HTTPS('fifa-tile'),
					alt: 'EA SPORTS FC 25',
					titleLinked: true,
					naturalWidth: 200,
					naturalHeight: 200,
					tileHint: true,
				}),
			],
			ogImage: '',
		};
		const gen2 = session.enterRoute({
			pathname: `/play/games/fc-25/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
			slug: 'fc-25',
		});
		await session.whenIdle();
		expect(gen2).toBeGreaterThan(gen1);
		expect(session.isLiveGeneration(gen1)).toBe(false);

		// Drain leftover timers — must not sample under gen1.
		const before = samples.length;
		sched.runAll();
		await session.whenIdle();
		const afterNav = samples.slice(before);
		expect(afterNav.every((s) => s.generation === gen2 && s.productId === FIFA_ID)).toBe(true);
		expect(samples.filter((s) => s.generation === gen1)).toHaveLength(1);
	});

	it('late tile then poster upgrade emits both samples under same generation', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		let phase: 'empty' | 'tile' | 'poster' = 'empty';

		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => {
				if (phase === 'empty') {
					return { title: '', h1Text: '', images: [], ogImage: '' };
				}
				if (phase === 'tile') {
					return {
						title: '',
						h1Text: 'EA SPORTS FC 25',
						images: [
							img({
								src: HTTPS('tile'),
								alt: 'EA SPORTS FC 25',
								titleLinked: true,
								naturalWidth: 200,
								naturalHeight: 200,
								tileHint: true,
							}),
						],
						ogImage: '',
					};
				}
				return {
					title: '',
					h1Text: 'EA SPORTS FC 25',
					images: [
						img({
							src: HTTPS('tile'),
							alt: 'EA SPORTS FC 25',
							titleLinked: true,
							naturalWidth: 200,
							naturalHeight: 200,
							tileHint: true,
						}),
						img({
							src: HTTPS('poster'),
							alt: 'Box',
							routeBound: true,
							naturalWidth: 300,
							naturalHeight: 450,
							posterHint: true,
						}),
					],
					ogImage: '',
				};
			},
			onSample: (s) => {
				samples.push(s);
				return true;
			},
			fallbackDelaysMs: [10, 20],
			maxDurationMs: 100,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		const gen = session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(samples[0].extracted.image).toBe(null);

		phase = 'tile';
		sched.runDelay(10);
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.image?.kind).toBe('tile');
		expect(session.isLiveGeneration(gen)).toBe(true);

		phase = 'poster';
		sched.runDelay(20);
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.image?.kind).toBe('poster');
		// Early stop after successful settled poster+name commit.
		expect(session.isLiveGeneration(gen)).toBe(false);
	});

	it('missing metadata timeout completes session without hanging', async () => {
		const sched = makeScheduler();
		const samples: MetadataSample[] = [];
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({ title: '', h1Text: '', images: [], ogImage: '' }),
			onSample: (s) => {
				samples.push(s);
				return true;
			},
			fallbackDelaysMs: [50],
			maxDurationMs: 100,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});
		const gen = session.enterRoute({
			pathname: `/stream/${COD_ID}`,
			productId: COD_ID,
			surface: 'play-preview',
		});
		await session.whenIdle();
		expect(session.isLiveGeneration(gen)).toBe(true);
		const before = samples.length;
		sched.runDelay(100);
		await session.whenIdle();
		// Hard stop enqueues a final sample before completing.
		expect(samples.length).toBeGreaterThan(before);
		expect(session.isLiveGeneration(gen)).toBe(false);
	});

	it('hard stop reports persistence failure when every sample mutation fails', async () => {
		const sched = makeScheduler();
		const completed: MetadataSessionCompleteInfo[] = [];
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({ title: '', h1Text: 'Game', images: [], ogImage: '' }),
			onSample: () => false,
			onComplete: (info) => completed.push(info),
			fallbackDelaysMs: [50],
			maxDurationMs: 100,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});
		session.enterRoute({
			pathname: `/stream/${COD_ID}`,
			productId: COD_ID,
			surface: 'play-preview',
		});
		await session.whenIdle();
		sched.runDelay(50);
		sched.runDelay(100);
		await session.whenIdle();
		expect(completed).toEqual([
			expect.objectContaining({ reason: 'timeout', persistenceSucceeded: false }),
		]);
	});

	it('hard stop preserves persisted no-image state as normal no-cover evidence', async () => {
		const sched = makeScheduler();
		const completed: MetadataSessionCompleteInfo[] = [];
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({ title: '', h1Text: 'Game', images: [], ogImage: '' }),
			onSample: () => true,
			onComplete: (info) => completed.push(info),
			fallbackDelaysMs: [],
			maxDurationMs: 100,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});
		session.enterRoute({
			pathname: `/stream/${COD_ID}`,
			productId: COD_ID,
			surface: 'play-preview',
		});
		await session.whenIdle();
		sched.runDelay(100);
		await session.whenIdle();
		expect(completed).toEqual([
			expect.objectContaining({ reason: 'timeout', persistenceSucceeded: true }),
		]);
	});

	it('awaits poster handler before session closes (early complete after settle)', async () => {
		const order: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const sched = makeScheduler();

		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({
				title: '',
				h1Text: 'EA SPORTS FC 25',
				images: [
					img({
						src: HTTPS('poster'),
						alt: 'EA SPORTS FC 25',
						routeBound: true,
						posterHint: true,
						naturalWidth: 300,
						naturalHeight: 450,
					}),
				],
				ogImage: '',
			}),
			onSample: async () => {
				order.push('handler-start');
				await gate;
				order.push('handler-end');
				return true;
			},
			fallbackDelaysMs: [],
			maxDurationMs: 10_000,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		const gen = session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		// Handler started but not settled → session still live.
		await Promise.resolve();
		expect(order).toEqual(['handler-start']);
		expect(session.isLiveGeneration(gen)).toBe(true);

		release();
		await session.whenIdle();
		expect(order).toEqual(['handler-start', 'handler-end']);
		expect(session.isLiveGeneration(gen)).toBe(false);
	});

	it('hard stop enqueues final sample that commits before complete', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		let sampleCount = 0;
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({
				title: '',
				h1Text: sampleCount === 0 ? '' : 'Late Name',
				images: [],
				ogImage: '',
			}),
			onSample: (s) => {
				sampleCount++;
				samples.push(s);
				return true;
			},
			fallbackDelaysMs: [],
			maxDurationMs: 100,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});
		const gen = session.enterRoute({
			pathname: `/play/launch/${COD_ID}`,
			productId: COD_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(samples).toHaveLength(1);
		expect(samples[0].extracted.name).toBe('');

		sched.runDelay(100);
		await session.whenIdle();
		expect(samples).toHaveLength(2);
		expect(samples[1].extracted.name).toBe('Late Name');
		expect(session.isLiveGeneration(gen)).toBe(false);
	});

	it('coalesces concurrent observer/fallback triggers into one ordered rerun', async () => {
		const events: string[] = [];
		const sched = makeScheduler();
		let inFlight = 0;
		let maxInFlight = 0;
		const touches: number[] = [];
		let touchPending = true;

		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({ title: '', h1Text: 'Game', images: [], ogImage: '' }),
			onSample: async () => {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				events.push('start');
				// Simulate deferred storage await without external gate.
				await Promise.resolve();
				await Promise.resolve();
				if (touchPending) {
					touches.push(1);
					touchPending = false;
				}
				inFlight--;
				events.push('end');
				return true;
			},
			fallbackDelaysMs: [10, 20, 30],
			maxDurationMs: 1000,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		session.enterRoute({
			pathname: `/play/launch/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		// Overlap fallback samples with the in-flight immediate sample chain.
		sched.runDelay(10);
		sched.runDelay(20);
		sched.runDelay(30);
		await session.whenIdle();

		expect(maxInFlight).toBe(1);
		// Concurrent triggers produce one serialized touch, not N races.
		expect(touches).toEqual([1]);
		// starts and ends alternate (serialized).
		for (let i = 0; i < events.length; i += 2) {
			expect(events[i]).toBe('start');
			expect(events[i + 1]).toBe('end');
		}
		// Immediate run + one coalesced rerun, never one run per trigger.
		expect(events.filter((e) => e === 'start').length).toBe(2);
	});

	it('early complete tears down observer/timers installed before immediate sample', async () => {
		const sched = makeScheduler();
		let disconnected = false;
		const session = new GameMetadataSession({
			document: { documentElement: {} as Element, body: null } as unknown as Document,
			buildDom: () => ({
				title: '',
				h1Text: 'FC 25',
				images: [
					img({
						src: HTTPS('poster'),
						alt: 'FC 25',
						routeBound: true,
						posterHint: true,
						naturalWidth: 300,
						naturalHeight: 450,
					}),
				],
				ogImage: '',
			}),
			onSample: () => true,
			fallbackDelaysMs: [50, 100],
			maxDurationMs: 200,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({
				disconnect: () => {
					disconnected = true;
				},
			}),
		});
		const gen = session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(session.isLiveGeneration(gen)).toBe(false);
		expect(disconnected).toBe(true);
		// All scheduled timers cancelled (not left running after complete).
		expect(sched.scheduled.every((j) => sched.cancelled.has(j.id))).toBe(true);
	});

	it('SPA stale localized COD h1 blanks name+image; later identity accepts new product', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		const localizedCod = 'コール オブ デューティ';
		let phase: 'cod' | 'stale-fifa' | 'fresh-fifa' = 'cod';

		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => {
				if (phase === 'cod') {
					return {
						title: '',
						h1Text: localizedCod,
						images: [
							img({
								src: HTTPS('cod-poster'),
								alt: localizedCod,
								routeBound: true,
								posterHint: true,
								naturalWidth: 300,
								naturalHeight: 450,
							}),
						],
						ogImage: '',
					};
				}
				if (phase === 'stale-fifa') {
					// Route is FIFA but SPA still paints localized COD header/h1.
					return {
						title: '',
						h1Text: localizedCod,
						images: [
							img({
								src: HTTPS('cod-poster'),
								alt: localizedCod,
								routeBound: true,
								posterHint: true,
								naturalWidth: 300,
								naturalHeight: 450,
							}),
						],
						ogImage: '',
					};
				}
				return {
					title: '',
					h1Text: 'EA SPORTS FC 25',
					images: [
						img({
							src: HTTPS('fifa-poster'),
							alt: 'EA SPORTS FC 25',
							routeBound: true,
							posterHint: true,
							naturalWidth: 300,
							naturalHeight: 450,
						}),
					],
					ogImage: '',
				};
			},
			onSample: (s) => {
				samples.push(s);
				return true;
			},
			fallbackDelaysMs: [10],
			maxDurationMs: 1000,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		session.enterRoute({
			pathname: `/play/launch/${COD_ID}`,
			productId: COD_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.name).toBe(localizedCod);
		expect(samples.at(-1)?.extracted.image?.url).toContain('cod-poster');

		phase = 'stale-fifa';
		session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
			slug: 'fc-25',
		});
		await session.whenIdle();
		const stale = samples.filter((s) => s.productId === FIFA_ID);
		expect(stale.length).toBeGreaterThan(0);
		// No old image/name accepted for the new product.
		expect(stale.every((s) => s.extracted.name === '')).toBe(true);
		expect(stale.every((s) => s.extracted.image === null)).toBe(true);
		// Still observing (not early-complete on blanked sample).
		expect(session.isLiveGeneration(session.currentGeneration())).toBe(true);

		phase = 'fresh-fifa';
		sched.runDelay(10);
		await session.whenIdle();
		const accepted = samples.filter(
			(s) => s.productId === FIFA_ID && s.extracted.name === 'EA SPORTS FC 25',
		);
		expect(accepted.length).toBeGreaterThan(0);
		expect(accepted.at(-1)?.extracted.image?.url).toContain('fifa-poster');
		expect(session.isLiveGeneration(session.currentGeneration())).toBe(false);
	});

	it('stale fingerprint ignores responsive query on same store art; different path proceeds', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		const codArtBase = HTTPS('cod-poster');
		let phase: 'cod' | 'stale-fifa-query' | 'fresh-fifa' = 'cod';

		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => {
				if (phase === 'cod') {
					return {
						title: '',
						h1Text: 'Call of Duty: Modern Warfare II',
						images: [
							img({
								src: `${codArtBase}?w=320`,
								alt: 'Call of Duty: Modern Warfare II',
								routeBound: true,
								posterHint: true,
								naturalWidth: 300,
								naturalHeight: 450,
							}),
						],
						ogImage: '',
					};
				}
				if (phase === 'stale-fifa-query') {
					return {
						title: '',
						h1Text: 'Call of Duty: Modern Warfare II',
						images: [
							img({
								src: `${codArtBase}?w=640&format=webp`,
								alt: 'Call of Duty: Modern Warfare II',
								routeBound: true,
								posterHint: true,
								naturalWidth: 300,
								naturalHeight: 450,
							}),
						],
						ogImage: '',
					};
				}
				return {
					title: '',
					h1Text: 'EA SPORTS FC 25',
					images: [
						img({
							src: HTTPS('fifa-poster'),
							alt: 'EA SPORTS FC 25',
							routeBound: true,
							posterHint: true,
							naturalWidth: 300,
							naturalHeight: 450,
						}),
					],
					ogImage: '',
				};
			},
			onSample: (s) => {
				samples.push(s);
				return true;
			},
			fallbackDelaysMs: [10],
			maxDurationMs: 1000,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		session.enterRoute({
			pathname: `/play/launch/${COD_ID}`,
			productId: COD_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.image?.url).toBe(`${codArtBase}?w=320`);

		phase = 'stale-fifa-query';
		session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		const suppressed = samples.filter((s) => s.productId === FIFA_ID);
		expect(suppressed.length).toBeGreaterThan(0);
		expect(suppressed.every((s) => s.extracted.name === '')).toBe(true);
		expect(suppressed.every((s) => s.extracted.image === null)).toBe(true);

		phase = 'fresh-fifa';
		sched.runDelay(10);
		await session.whenIdle();
		const accepted = samples.filter(
			(s) => s.productId === FIFA_ID && s.extracted.name === 'EA SPORTS FC 25',
		);
		expect(accepted.length).toBeGreaterThan(0);
		expect(accepted.at(-1)?.extracted.image?.url).toContain('fifa-poster');
	});

	it('failed persistence does not complete; later retry can succeed', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		let failOnce = true;

		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({
				title: '',
				h1Text: 'EA SPORTS FC 25',
				images: [
					img({
						src: HTTPS('fifa-poster'),
						alt: 'EA SPORTS FC 25',
						routeBound: true,
						posterHint: true,
						naturalWidth: 300,
						naturalHeight: 450,
					}),
				],
				ogImage: '',
			}),
			onSample: (s) => {
				samples.push(s);
				if (failOnce) {
					failOnce = false;
					return false; // mutation failed — keep observing
				}
				return true;
			},
			fallbackDelaysMs: [10],
			maxDurationMs: 1000,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		const gen = session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		// First poster+name sample failed persistence → still live.
		expect(samples).toHaveLength(1);
		expect(samples[0].extracted.image?.kind).toBe('poster');
		expect(session.isLiveGeneration(gen)).toBe(true);

		// Retry succeeds → early complete.
		sched.runDelay(10);
		await session.whenIdle();
		expect(samples).toHaveLength(2);
		expect(session.isLiveGeneration(gen)).toBe(false);
	});

	it('nav while old handler pending seeds fingerprint and blocks old h1 on new product', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		let releaseCod!: () => void;
		const codGate = new Promise<void>((resolve) => {
			releaseCod = resolve;
		});
		let phase: 'cod' | 'stale-fifa' = 'cod';

		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => {
				if (phase === 'cod') {
					return {
						title: '',
						h1Text: 'Call of Duty: Modern Warfare II',
						images: [
							img({
								src: HTTPS('cod-poster'),
								alt: 'Call of Duty: Modern Warfare II',
								routeBound: true,
								posterHint: true,
								naturalWidth: 300,
								naturalHeight: 450,
							}),
						],
						ogImage: '',
					};
				}
				// FIFA route still paints COD header.
				return {
					title: '',
					h1Text: 'Call of Duty: Modern Warfare II',
					images: [
						img({
							src: HTTPS('cod-poster'),
							alt: 'Call of Duty: Modern Warfare II',
							routeBound: true,
							posterHint: true,
							naturalWidth: 300,
							naturalHeight: 450,
						}),
					],
					ogImage: '',
				};
			},
			onSample: async (s) => {
				samples.push(s);
				if (s.productId === COD_ID) {
					await codGate; // slow COD commit still in flight during nav
				}
				return true;
			},
			fallbackDelaysMs: [],
			maxDurationMs: 10_000,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		session.enterRoute({
			pathname: `/play/launch/${COD_ID}`,
			productId: COD_ID,
			surface: 'xbox-play',
		});
		// COD handler started, identity seeded before await — do not release yet.
		await Promise.resolve();
		expect(samples).toHaveLength(1);

		// Navigate while COD handler still pending.
		phase = 'stale-fifa';
		session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
			slug: 'fc-25',
		});
		// FIFA immediate sample may enqueue; release COD so chain drains.
		releaseCod();
		await session.whenIdle();

		const fifaSamples = samples.filter((s) => s.productId === FIFA_ID);
		expect(fifaSamples.length).toBeGreaterThan(0);
		// Seeded fingerprint blocks old COD h1/header on FIFA product.
		expect(fifaSamples.every((s) => s.extracted.name === '')).toBe(true);
		expect(fifaSamples.every((s) => s.extracted.image === null)).toBe(true);
		expect(session.isLiveGeneration(session.currentGeneration())).toBe(true);
	});

	it('same title with different art is accepted (not stale)', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		let phase: 'game-a' | 'game-b' = 'game-a';

		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => {
				if (phase === 'game-a') {
					return {
						title: '',
						h1Text: 'Shared Title Edition',
						images: [
							img({
								src: HTTPS('art-a'),
								alt: 'Shared Title Edition',
								routeBound: true,
								posterHint: true,
								naturalWidth: 300,
								naturalHeight: 450,
							}),
						],
						ogImage: '',
					};
				}
				return {
					title: '',
					h1Text: 'Shared Title Edition',
					images: [
						img({
							src: HTTPS('art-b'),
							alt: 'Shared Title Edition',
							routeBound: true,
							posterHint: true,
							naturalWidth: 300,
							naturalHeight: 450,
						}),
					],
					ogImage: '',
				};
			},
			onSample: (s) => {
				samples.push(s);
				return true;
			},
			fallbackDelaysMs: [],
			maxDurationMs: 10_000,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		session.enterRoute({
			pathname: `/play/launch/${COD_ID}`,
			productId: COD_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.image?.url).toContain('art-a');

		phase = 'game-b';
		const gen2 = session.enterRoute({
			pathname: `/play/games/shared/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		const accepted = samples.filter((s) => s.productId === FIFA_ID);
		expect(accepted).toHaveLength(1);
		// Same title, different art → accepted immediately.
		expect(accepted[0].extracted.name).toBe('Shared Title Edition');
		expect(accepted[0].extracted.image?.url).toContain('art-b');
		expect(session.isLiveGeneration(gen2)).toBe(false);
	});

	it('preserves tile fingerprint through same-product blank art before navigation', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		let phase: 'tile' | 'blank' | 'stale-next' = 'tile';
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({
				title: '',
				h1Text: 'Call of Duty: Localized Edition',
				images:
					phase === 'blank'
						? []
						: [
								img({
									src: HTTPS('cod-tile'),
									alt: 'Call of Duty: Localized Edition',
									routeBound: true,
									tileHint: true,
									naturalWidth: 200,
									naturalHeight: 200,
								}),
							],
				ogImage: '',
			}),
			onSample: (sample) => {
				samples.push(sample);
				return true;
			},
			fallbackDelaysMs: [10],
			maxDurationMs: 1000,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});
		session.enterRoute({
			pathname: `/play/launch/${COD_ID}`,
			productId: COD_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		phase = 'blank';
		sched.runDelay(10);
		await session.whenIdle();

		phase = 'stale-next';
		session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		const stale = samples.filter((sample) => sample.productId === FIFA_ID);
		expect(stale).toHaveLength(1);
		expect(stale[0].extracted).toMatchObject({ name: '', image: null });
	});

	it('identical fingerprint suppressed during grace, allowed after', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		let clock = 1_000_000;
		const sameDom = (): GameMetadataDom => ({
			title: '',
			h1Text: 'Twin SKU Title',
			images: [
				img({
					src: HTTPS('shared-art'),
					alt: 'Twin SKU Title',
					routeBound: true,
					posterHint: true,
					naturalWidth: 300,
					naturalHeight: 450,
				}),
			],
			ogImage: '',
		});

		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: sameDom,
			onSample: (s) => {
				samples.push(s);
				return true;
			},
			fallbackDelaysMs: [50],
			maxDurationMs: 10_000,
			transitionGraceMs: 3_000,
			now: () => clock,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		session.enterRoute({
			pathname: `/play/launch/${COD_ID}`,
			productId: COD_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.name).toBe('Twin SKU Title');

		// Enter twin product while grace active — identical fingerprint blanked.
		const gen2 = session.enterRoute({
			pathname: `/play/games/twin/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		const duringGrace = samples.filter((s) => s.productId === FIFA_ID);
		expect(duringGrace.length).toBeGreaterThan(0);
		expect(duringGrace.every((s) => s.extracted.name === '')).toBe(true);
		expect(duringGrace.every((s) => s.extracted.image === null)).toBe(true);
		expect(session.isLiveGeneration(gen2)).toBe(true);

		// Advance past grace; fallback sample accepts stable identical metadata.
		clock += 3_001;
		sched.runDelay(50);
		await session.whenIdle();
		const afterGrace = samples.filter(
			(s) => s.productId === FIFA_ID && s.extracted.name === 'Twin SKU Title',
		);
		expect(afterGrace.length).toBeGreaterThan(0);
		expect(afterGrace.at(-1)?.extracted.image?.url).toContain('shared-art');
		expect(session.isLiveGeneration(gen2)).toBe(false);
	});

	it('allows partial prior fingerprint after transition grace', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		let clock = 1_000_000;
		let partial = false;
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({
				title: '',
				h1Text: 'Twin SKU Title',
				images: partial
					? []
					: [
							img({
								src: HTTPS('shared-art'),
								alt: 'Twin SKU Title',
								routeBound: true,
								posterHint: true,
								naturalWidth: 300,
								naturalHeight: 450,
							}),
						],
				ogImage: '',
			}),
			onSample: (sample) => {
				samples.push(sample);
				return true;
			},
			fallbackDelaysMs: [50],
			maxDurationMs: 10_000,
			transitionGraceMs: 3_000,
			now: () => clock,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});
		session.enterRoute({
			pathname: `/play/launch/${COD_ID}`,
			productId: COD_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		partial = true;
		session.enterRoute({
			pathname: `/play/games/twin/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.name).toBe('');
		clock += 3_001;
		sched.runDelay(50);
		await session.whenIdle();
		expect(samples.at(-1)?.extracted).toMatchObject({ name: 'Twin SKU Title', image: null });
	});

	it('exactly one final hard-stop sample (no fallback at maxDuration)', async () => {
		const samples: MetadataSample[] = [];
		const sched = makeScheduler();
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({ title: '', h1Text: '', images: [], ogImage: '' }),
			onSample: (s) => {
				samples.push(s);
				return true;
			},
			// 100 appears in fallback list AND as maxDuration — must not double-fire.
			fallbackDelaysMs: [50, 100],
			maxDurationMs: 100,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});

		const gen = session.enterRoute({
			pathname: `/stream/${COD_ID}`,
			productId: COD_ID,
			surface: 'play-preview',
		});
		await session.whenIdle();
		// Immediate sample only so far.
		expect(samples).toHaveLength(1);

		// Fallback at 50ms.
		sched.runDelay(50);
		await session.whenIdle();
		expect(samples).toHaveLength(2);

		// Hard stop at 100ms — one final sample only (fallback@100 skipped).
		sched.runDelay(100);
		await session.whenIdle();
		expect(samples).toHaveLength(3);
		expect(session.isLiveGeneration(gen)).toBe(false);

		// Re-running 100ms timers must not produce more samples after complete.
		sched.runDelay(100);
		await session.whenIdle();
		expect(samples).toHaveLength(3);
	});

	it('refresh route ends at 12s, completes once, and reports best successful kind', async () => {
		const sched = makeScheduler();
		const completed: Array<{ reason: string; bestImageKind?: string }> = [];
		let phase: 'tile' | 'poster' = 'tile';
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({
				title: '',
				h1Text: 'EA SPORTS FC 25',
				images: [
					img({
						src: HTTPS(phase),
						alt: 'EA SPORTS FC 25',
						titleLinked: true,
						naturalWidth: phase === 'poster' ? 300 : 200,
						naturalHeight: phase === 'poster' ? 450 : 200,
						posterHint: phase === 'poster',
						tileHint: phase === 'tile',
					}),
				],
				ogImage: '',
			}),
			onSample: () => true,
			onComplete: (info) => completed.push(info),
			fallbackDelaysMs: [6000, 13000],
			maxDurationMs: 15000,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});
		const generation = session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
			maxDurationMs: 12000,
		});
		await session.whenIdle();
		sched.runDelay(12000);
		await session.whenIdle();
		expect(session.isLiveGeneration(generation)).toBe(false);
		expect(completed).toEqual([
			expect.objectContaining({ reason: 'timeout', bestImageKind: 'tile' }),
		]);
		// Cancelled 13s fallback cannot produce a second completion.
		phase = 'poster';
		sched.runDelay(13000);
		await session.whenIdle();
		expect(completed).toHaveLength(1);
	});

	it('tracks tile over hero as best persisted kind', async () => {
		const sched = makeScheduler();
		let phase: 'hero' | 'tile' = 'hero';
		const completed: MetadataSessionCompleteInfo[] = [];
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({ title: '', h1Text: 'Game', images: [], ogImage: '' }),
			extract: () => ({
				name: 'Game',
				surface: 'xbox-play',
				locale: undefined,
				image: { url: HTTPS(phase), kind: phase },
			}),
			onSample: () => true,
			onComplete: (info) => completed.push(info),
			fallbackDelaysMs: [10],
			maxDurationMs: 20,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});
		session.enterRoute({
			pathname: `/play/games/game/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		phase = 'tile';
		sched.runDelay(10);
		await session.whenIdle();
		sched.runDelay(20);
		await session.whenIdle();
		expect(completed).toEqual([
			expect.objectContaining({ reason: 'timeout', bestImageKind: 'tile' }),
		]);
	});

	it('onComplete reports poster as best successful kind once after tile upgrade', async () => {
		const sched = makeScheduler();
		const completed: MetadataSessionCompleteInfo[] = [];
		let phase: 'tile' | 'poster' = 'tile';
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({
				title: '',
				h1Text: 'EA SPORTS FC 25',
				images: [
					img({
						src: HTTPS(phase),
						alt: 'EA SPORTS FC 25',
						titleLinked: true,
						naturalWidth: phase === 'poster' ? 300 : 200,
						naturalHeight: phase === 'poster' ? 450 : 200,
						posterHint: phase === 'poster',
						tileHint: phase === 'tile',
					}),
				],
				ogImage: '',
			}),
			onSample: () => true,
			onComplete: (info) => completed.push(info),
			fallbackDelaysMs: [10],
			maxDurationMs: 100,
			schedule: sched.schedule,
			cancel: sched.cancel,
			observe: () => ({ disconnect: () => undefined }),
		});
		session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		phase = 'poster';
		sched.runDelay(10);
		await session.whenIdle();
		expect(completed).toEqual([
			expect.objectContaining({ reason: 'poster', productId: FIFA_ID, bestImageKind: 'poster' }),
		]);
		sched.runDelay(100);
		await session.whenIdle();
		expect(completed).toHaveLength(1);
	});
});

describe('candidate image-load barrier', () => {
	function extractedCandidates(
		candidates: NonNullable<ReturnType<typeof extractGameMetadataFromDom>['candidates']>,
	) {
		return {
			name: 'Mortal Kombat 11',
			surface: 'xbox-play' as const,
			locale: undefined,
			image: null,
			candidates,
		};
	}

	function sessionForCandidates(
		candidates: NonNullable<ReturnType<typeof extractGameMetadataFromDom>['candidates']>,
		loadImage: ConstructorParameters<typeof GameMetadataSession>[0]['loadImage'],
		candidateTimeoutMs = 25,
	) {
		const sched = makeScheduler();
		const samples: MetadataSample[] = [];
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({ title: '', h1Text: 'Mortal Kombat 11', images: [], ogImage: '' }),
			extract: () => extractedCandidates(candidates),
			loadImage,
			candidateTimeoutMs,
			onSample: (sample) => {
				samples.push(sample);
				return true;
			},
			fallbackDelaysMs: [10],
			maxDurationMs: 100,
			schedule: sched.schedule,
			cancel: sched.cancel,
			now: () => 0,
			observe: () => ({ disconnect: () => undefined }),
		});
		return { session, sched, samples };
	}

	it('runs document adapter SSR candidates through async barrier and selects 1440x2160 poster', async () => {
		let releasePoster!: () => void;
		const poster = new Promise<{ width: number; height: number }>((resolve) => {
			releasePoster = () => resolve({ width: 1440, height: 2160 });
		});
		const document = {
			title: '',
			images: [],
			querySelector(selector: string) {
				if (selector === 'h1') return { textContent: 'Mortal Kombat 11' };
				if (selector === 'script#__SSR_LOADER_DATA__[type="application/json"]') {
					return { textContent: JSON.stringify(mortalKombatSsr) };
				}
				return null;
			},
			documentElement: null,
			body: null,
		} as unknown as Document;
		const samples: MetadataSample[] = [];
		const session = new GameMetadataSession({
			document,
			loadImage: (candidate) => {
				if (candidate.url.includes('1440x2160')) return poster;
				if (candidate.kind === 'tile') return { width: 1080, height: 1080 };
				return { width: 1920, height: 1080 };
			},
			onSample: (sample) => {
				samples.push(sample);
				return true;
			},
			fallbackDelaysMs: [],
			observe: () => ({ disconnect: () => undefined }),
		});
		session.enterRoute({
			pathname: `/play/games/mortal-kombat/${MK_ID}`,
			productId: MK_ID,
			surface: 'xbox-play',
		});
		await Promise.resolve();
		expect(samples).toHaveLength(0);
		releasePoster();
		await session.whenIdle();
		expect(samples).toHaveLength(1);
		expect(samples[0].extracted.image).toEqual({
			url: expect.stringContaining('1440x2160'),
			kind: 'poster',
		});
	});

	it('waits slower poster before timeout instead of prematurely choosing tile', async () => {
		let releasePoster!: () => void;
		const poster = new Promise<{ width: number; height: number }>((resolve) => {
			releasePoster = () => resolve({ width: 1440, height: 2160 });
		});
		const { session, samples } = sessionForCandidates(
			[
				{ url: HTTPS('poster'), kind: 'poster', source: 'ssr' },
				{ url: HTTPS('tile'), kind: 'tile', source: 'ssr' },
			],
			(candidate) => (candidate.kind === 'poster' ? poster : { width: 1080, height: 1080 }),
		);
		session.enterRoute({
			pathname: `/play/games/mk/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await Promise.resolve();
		expect(samples).toHaveLength(0);
		releasePoster();
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.image?.kind).toBe('poster');
	});

	it('uses loaded tile on poster timeout, then upgrades when poster loads later', async () => {
		let latePoster = true;
		const { session, sched, samples } = sessionForCandidates(
			[
				{ url: HTTPS('poster'), kind: 'poster', source: 'ssr' },
				{ url: HTTPS('tile'), kind: 'tile', source: 'ssr' },
			],
			(candidate) => {
				if (candidate.kind !== 'poster') return { width: 1080, height: 1080 };
				return latePoster ? new Promise(() => undefined) : { width: 1440, height: 2160 };
			},
		);
		session.enterRoute({
			pathname: `/play/games/mk/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await Promise.resolve();
		await Promise.resolve();
		sched.runDelay(25);
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.image?.kind).toBe('tile');
		latePoster = false;
		sched.runDelay(10);
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.image?.kind).toBe('poster');
	});

	it('rejects failed, portrait, and unknown hero candidates; accepts loaded landscape hero', async () => {
		const hero = { url: HTTPS('hero'), kind: 'hero' as const, source: 'ssr' as const };
		for (const dimensions of [null, { width: 900, height: 1200 }, { width: 0, height: 0 }]) {
			const { session, sched, samples } = sessionForCandidates([hero], () => dimensions);
			session.enterRoute({
				pathname: `/play/games/mk/${FIFA_ID}`,
				productId: FIFA_ID,
				surface: 'xbox-play',
			});
			if (dimensions === null) sched.runDelay(25);
			await session.whenIdle();
			expect(samples.at(-1)?.extracted.image).toBeNull();
		}
		const { session, samples } = sessionForCandidates([hero], () => ({
			width: 1920,
			height: 1080,
		}));
		session.enterRoute({
			pathname: `/play/games/mk/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(samples.at(-1)?.extracted.image).toEqual({ url: HTTPS('hero'), kind: 'hero' });
	});

	it('aborts hanging candidate loaders on timeout without retaining pending work', async () => {
		let aborts = 0;
		const { session, sched, samples } = sessionForCandidates(
			[{ url: HTTPS('poster'), kind: 'poster', source: 'ssr' }],
			(_candidate, signal) =>
				new Promise(() => {
					signal?.addEventListener('abort', () => aborts++, { once: true });
				}),
		);
		session.enterRoute({
			pathname: `/play/games/mk/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await Promise.resolve();
		await Promise.resolve();
		sched.runDelay(25);
		await session.whenIdle();
		expect(aborts).toBe(1);
		expect(samples.at(-1)?.extracted.image).toBeNull();
	});

	it('hard stop discards coalesced rerun, aborts current loader, then finalizes once', async () => {
		const sched = makeScheduler();
		let clock = 0;
		let aborts = 0;
		const samples: MetadataSample[] = [];
		const session = new GameMetadataSession({
			document: {} as Document,
			buildDom: () => ({ title: '', h1Text: 'Game', images: [], ogImage: '' }),
			extract: () => extractedCandidates([{ url: HTTPS('poster'), kind: 'poster', source: 'ssr' }]),
			loadImage: (_candidate, signal) =>
				new Promise((resolve) => {
					signal?.addEventListener(
						'abort',
						() => {
							aborts++;
							resolve(null);
						},
						{ once: true },
					);
				}),
			onSample: (sample) => {
				samples.push(sample);
				return true;
			},
			candidateTimeoutMs: 500,
			fallbackDelaysMs: [50],
			maxDurationMs: 100,
			schedule: sched.schedule,
			cancel: sched.cancel,
			now: () => clock,
			observe: () => ({ disconnect: () => undefined }),
		});
		const generation = session.enterRoute({
			pathname: `/play/games/mk/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await Promise.resolve();
		sched.runDelay(50); // queues one rerun while initial loader remains active.
		clock = 100;
		sched.runDelay(100);
		await session.whenIdle();
		expect(aborts).toBeGreaterThanOrEqual(1);
		expect(samples).toHaveLength(1);
		expect(session.isLiveGeneration(generation)).toBe(false);
	});

	it('cancelling during pending candidate loading aborts loader and blocks commit', async () => {
		let aborts = 0;
		const { session, samples } = sessionForCandidates(
			[{ url: HTTPS('poster'), kind: 'poster', source: 'ssr' }],
			(_candidate, signal) =>
				new Promise((resolve) => {
					signal?.addEventListener(
						'abort',
						() => {
							aborts++;
							resolve(null);
						},
						{ once: true },
					);
				}),
		);
		session.enterRoute({
			pathname: `/play/games/mk/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await Promise.resolve();
		session.cancel();
		await session.whenIdle();
		expect(aborts).toBe(1);
		expect(samples).toHaveLength(0);
	});
});

describe('production DOM adapter evidence (stable + preview)', () => {
	function fakeImg(attrs: {
		src: string;
		alt?: string;
		width?: number;
		height?: number;
		naturalWidth?: number;
		naturalHeight?: number;
		complete?: boolean;
		className?: string;
		testId?: string;
		role?: string;
	}): HTMLImageElement {
		const el = {
			src: attrs.src,
			currentSrc: attrs.src,
			alt: attrs.alt ?? '',
			width: attrs.width ?? 0,
			height: attrs.height ?? 0,
			naturalWidth: attrs.naturalWidth ?? 0,
			naturalHeight: attrs.naturalHeight ?? 0,
			complete: attrs.complete ?? false,
			className: attrs.className ?? '',
			getAttribute(name: string): string | null {
				const n = name.toLowerCase();
				if (n === 'alt') return attrs.alt ?? '';
				if (n === 'class') return attrs.className ?? '';
				if (n === 'data-testid' || n === 'data-test-id') return attrs.testId ?? null;
				if (n === 'role') return attrs.role ?? null;
				if (n === 'aria-hidden') return null;
				return null;
			},
		};
		return el as unknown as HTMLImageElement;
	}

	function fakeDoc(parts: {
		title?: string;
		h1?: string;
		images: ReturnType<typeof fakeImg>[];
	}): Document {
		return {
			title: parts.title ?? '',
			images: parts.images,
			querySelector(sel: string) {
				if (sel === 'h1') {
					return parts.h1 ? { textContent: parts.h1, getAttribute: () => null } : null;
				}
				if (sel === 'meta[property="og:image"]') return null;
				return null;
			},
			documentElement: null,
			body: null,
		} as unknown as Document;
	}

	it('does not treat CSS or attribute dimensions as loaded evidence', async () => {
		const doc = fakeDoc({
			h1: 'EA SPORTS FC 25',
			images: [
				fakeImg({
					src: HTTPS('css-sized'),
					alt: 'EA SPORTS FC 25',
					width: 300,
					height: 450,
					testId: 'ProductDetailsHeaderBoxArt',
				}),
			],
		});
		const cssOnly = extractGameMetadataFromDom(
			buildGameMetadataDom(doc),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(cssOnly.candidates?.[0]).not.toHaveProperty('loaded');
		let loads = 0;
		const samples: MetadataSample[] = [];
		const session = new GameMetadataSession({
			document: doc,
			loadImage: () => {
				loads++;
				return { width: 300, height: 450 };
			},
			onSample: (sample) => {
				samples.push(sample);
				return true;
			},
			fallbackDelaysMs: [],
			observe: () => ({ disconnect: () => undefined }),
		});
		session.enterRoute({
			pathname: `/play/games/fc/${FIFA_ID}`,
			productId: FIFA_ID,
			surface: 'xbox-play',
		});
		await session.whenIdle();
		expect(loads).toBe(1);
		expect(samples[0].extracted.image?.kind).toBe('poster');

		const loadedDoc = fakeDoc({
			h1: 'EA SPORTS FC 25',
			images: [
				fakeImg({
					src: HTTPS('natural-loaded'),
					alt: 'EA SPORTS FC 25',
					width: 300,
					height: 450,
					naturalWidth: 600,
					naturalHeight: 900,
					complete: true,
					testId: 'ProductDetailsHeaderBoxArt',
				}),
			],
		});
		const loaded = extractGameMetadataFromDom(
			buildGameMetadataDom(loadedDoc),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(loaded.candidates?.[0]).toMatchObject({ loaded: true, width: 600, height: 900 });
	});

	it('marks header box art routeBound only with test-id AND h1↔alt linkage', () => {
		const doc = fakeDoc({
			h1: 'EA SPORTS FC 25',
			images: [
				fakeImg({
					src: HTTPS('bg'),
					alt: 'Background',
					width: 1920,
					height: 1080,
					naturalWidth: 1920,
					naturalHeight: 1080,
				}),
				fakeImg({
					src: HTTPS('header-poster'),
					alt: 'EA SPORTS FC 25',
					width: 300,
					height: 450,
					naturalWidth: 300,
					naturalHeight: 450,
					testId: 'ProductDetailsHeaderBoxArt',
				}),
				fakeImg({
					src: HTTPS('orphan'),
					alt: 'Random',
					width: 800,
					height: 800,
					naturalWidth: 800,
					naturalHeight: 800,
				}),
			],
		});
		const dom = buildGameMetadataDom(doc);
		const header = dom.images.find((i) => i.src.includes('header-poster'));
		const orphan = dom.images.find((i) => i.src.includes('orphan'));
		const bg = dom.images.find((i) => i.src.includes('bg'));
		expect(header?.routeBound).toBe(true);
		expect(header?.titleLinked).toBe(true);
		expect(header?.posterHint).toBe(true);
		expect(orphan?.routeBound).toBeUndefined();
		expect(bg?.decorativeHint).toBe(true);

		const meta = extractGameMetadataFromDom(dom, { productId: FIFA_ID }, 'xbox-play');
		expect(meta.image?.url).toContain('header-poster');
		expect(meta.image?.kind).toBe('poster');
		expect(meta.name).toBe('EA SPORTS FC 25');
	});

	it('header test-id alone without h1↔alt is not routeBound (poster hint only)', () => {
		const doc = fakeDoc({
			h1: 'EA SPORTS FC 25',
			images: [
				fakeImg({
					src: HTTPS('stale-header'),
					alt: 'Call of Duty: Modern Warfare II',
					width: 300,
					height: 450,
					naturalWidth: 300,
					naturalHeight: 450,
					testId: 'ProductDetailsHeaderBoxArt',
				}),
			],
		});
		const dom = buildGameMetadataDom(doc);
		const header = dom.images[0];
		expect(header.posterHint).toBe(true);
		expect(header.routeBound).toBeUndefined();
		expect(header.titleLinked).toBeUndefined();
		const meta = extractGameMetadataFromDom(dom, { productId: FIFA_ID }, 'xbox-play');
		// Poster hint alone does not prove identity → no image.
		expect(meta.image).toBe(null);
		expect(meta.name).toBe('EA SPORTS FC 25');
	});

	it('stale previous h1 + stale header test-id persists no old image for new product', () => {
		// Product is FIFA but SPA still shows COD h1 + COD header box art.
		const staleDoc = fakeDoc({
			h1: 'Call of Duty: Modern Warfare II',
			images: [
				fakeImg({
					src: HTTPS('cod-header'),
					alt: 'Call of Duty: Modern Warfare II',
					width: 300,
					height: 450,
					naturalWidth: 300,
					naturalHeight: 450,
					testId: 'ProductDetailsHeaderBoxArt',
				}),
			],
		});
		// Extract under FIFA product id — art is linked to COD h1, not product-bound.
		// Adapter marks routeBound (test-id + h1 alt match) but that h1 is the wrong game.
		// Session-level stale guard blanks this; pure extract still returns COD name.
		const staleMeta = extractGameMetadataFromDom(
			buildGameMetadataDom(staleDoc),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		// Pure extract returns DOM h1; session blanks when product changed.
		expect(staleMeta.name).toBe('Call of Duty: Modern Warfare II');
		expect(staleMeta.image?.url).toContain('cod-header');

		// After DOM updates to FIFA identity, accept new poster.
		const freshDoc = fakeDoc({
			h1: 'EA SPORTS FC 25',
			images: [
				fakeImg({
					src: HTTPS('fifa-header'),
					alt: 'EA SPORTS FC 25',
					width: 300,
					height: 450,
					naturalWidth: 300,
					naturalHeight: 450,
					testId: 'ProductDetailsHeaderBoxArt',
				}),
			],
		});
		const freshMeta = extractGameMetadataFromDom(
			buildGameMetadataDom(freshDoc),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(freshMeta.name).toBe('EA SPORTS FC 25');
		expect(freshMeta.image?.url).toContain('fifa-header');
		expect(freshMeta.image?.url).not.toContain('cod-header');
	});

	it('preview title-linked tile is accepted when alt matches h1', () => {
		const doc = fakeDoc({
			h1: 'Call of Duty: Modern Warfare II',
			images: [
				fakeImg({
					src: HTTPS('hero'),
					alt: 'Background',
					width: 1200,
					height: 400,
					naturalWidth: 1200,
					naturalHeight: 400,
				}),
				fakeImg({
					src: HTTPS('stream-tile'),
					alt: 'Call of Duty: Modern Warfare II',
					width: 250,
					height: 350,
					naturalWidth: 250,
					naturalHeight: 350,
				}),
			],
		});
		const dom = buildGameMetadataDom(doc);
		const tile = dom.images.find((i) => i.src.includes('stream-tile'));
		expect(tile?.titleLinked).toBe(true);
		const meta = extractGameMetadataFromDom(
			dom,
			{ productId: COD_ID, slug: 'call-of-duty' },
			'play-preview',
		);
		expect(meta.image?.url).toContain('stream-tile');
		expect(meta.name).toBe('Call of Duty: Modern Warfare II');
	});

	it('COD→FIFA stale DOM: wrong art without FIFA evidence is rejected', () => {
		const doc = fakeDoc({
			h1: 'EA SPORTS FC 25',
			images: [
				fakeImg({
					src: HTTPS('cod-stale'),
					alt: 'Call of Duty poster',
					width: 500,
					height: 700,
					naturalWidth: 500,
					naturalHeight: 700,
				}),
				fakeImg({
					src: HTTPS('fifa-tile'),
					alt: 'EA SPORTS FC 25',
					width: 200,
					height: 200,
					naturalWidth: 200,
					naturalHeight: 200,
				}),
			],
		});
		const meta = extractGameMetadataFromDom(
			buildGameMetadataDom(doc),
			{ productId: FIFA_ID },
			'xbox-play',
		);
		expect(meta.image?.url).toContain('fifa-tile');
		expect(meta.image?.url).not.toContain('cod-stale');
	});
});

describe('h1-only trusted name extraction', () => {
	it('title-only DOM yields empty name (does not use document.title)', () => {
		const meta = extractGameMetadataFromDom(
			{
				title: 'Play EA SPORTS FC™ 25 | Xbox Cloud Gaming (Beta)',
				h1Text: '',
				images: [],
				ogImage: '',
			},
			{ productId: FIFA_ID, slug: 'ea-sports-fc-25' },
			'xbox-play',
		);
		expect(meta.name).toBe('');
	});

	it('slug-only context yields empty name (slug is not persisted as name)', () => {
		const meta = extractGameMetadataFromDom(
			{ title: '', h1Text: '', images: [], ogImage: '' },
			{ productId: FIFA_ID, slug: 'ea-sports-fc-25' },
			'xbox-play',
		);
		expect(meta.name).toBe('');
	});

	it('observationFromSample omits empty name so existing h1 is preserved', () => {
		const obs = observationFromSample(
			sampleFrom({
				productId: FIFA_ID,
				surface: 'xbox-play',
				slug: 'fc-25',
				extracted: { name: '', surface: 'xbox-play', locale: undefined, image: null },
			}),
		);
		expect(obs).not.toHaveProperty('name');
		expect(obs.slug).toBe('fc-25');
	});
});

describe('route visit touch semantics (pure)', () => {
	it('away/back same product retouches lastSeen; same-route re-resolve does not', () => {
		let state = normalizeProfilesState(undefined);
		state = observeSeenGame(state, FIFA_ID, {
			name: 'FC 25',
			slug: 'fc-25',
			surface: 'xbox-play',
			touchLastSeen: true,
		});
		const first = state.seenGames[FIFA_ID].lastSeen;

		// Same-route re-resolve: touchLastSeen false, no metadata change → lastSeen stable.
		state = observeSeenGame(state, FIFA_ID, {
			name: 'FC 25',
			slug: 'fc-25',
			surface: 'xbox-play',
			touchLastSeen: false,
		});
		expect(state.seenGames[FIFA_ID].lastSeen).toBe(first);

		// Away/back: new touch.
		vi.useFakeTimers();
		vi.setSystemTime(first + 60_000);
		state = observeSeenGame(state, FIFA_ID, {
			name: 'FC 25',
			slug: 'fc-25',
			surface: 'xbox-play',
			touchLastSeen: true,
		});
		expect(state.seenGames[FIFA_ID].lastSeen).toBeGreaterThan(first);
		vi.useRealTimers();
	});
});

describe('observationFromSample', () => {
	it('maps extracted fields into observation without touch flag', () => {
		const obs = observationFromSample(
			sampleFrom({
				productId: FIFA_ID,
				surface: 'xbox-play',
				slug: 'fc-25',
				extracted: {
					name: 'FC 25',
					surface: 'xbox-play',
					locale: 'en-US',
					image: { url: HTTPS('p'), kind: 'poster' },
				},
			}),
		);
		expect(obs).toEqual({
			name: 'FC 25',
			slug: 'fc-25',
			imageUrl: HTTPS('p'),
			imageKind: 'poster',
			surface: 'xbox-play',
			locale: 'en-US',
		});
		expect(obs).not.toHaveProperty('touchLastSeen');
	});
});
