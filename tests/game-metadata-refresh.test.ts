import { describe, expect, it, vi } from 'vitest';
import {
	GameMetadataRefreshCoordinator,
	parseRefreshSessionMarker,
	type RefreshScheduler,
} from '../src/background/game-metadata-refresh';
import { buildRefreshAttemptOrder } from '../src/content/game-metadata';
import type { SeenGame } from '../src/core/profiles';
import type { RefreshGameMetadataReport } from '../src/shared/game-metadata-refresh-protocol';

const ID = '9N872NBW5XG5';
const OTHER_ID = 'C17GQF31D617';
function game(overrides: Partial<SeenGame> = {}): SeenGame {
	return {
		name: 'Call of Duty',
		slug: 'call-of-duty',
		lastSeen: 1,
		surface: 'xbox-play',
		...overrides,
	};
}

type Timer = { id: number; delay: number; callback: () => void };
function scheduler(): RefreshScheduler & { timers: Timer[]; run(delay: number): void } {
	const timers: Timer[] = [];
	const cancelled = new Set<number>();
	let id = 0;
	return {
		timers,
		schedule(callback, delay) {
			const timer = { id: ++id, delay, callback };
			timers.push(timer);
			return timer.id;
		},
		cancel(timer) {
			cancelled.add(timer as number);
		},
		run(delay) {
			for (const timer of [...timers]) {
				if (timer.delay === delay && !cancelled.has(timer.id)) timer.callback();
			}
		},
	};
}

function report(overrides: Partial<RefreshGameMetadataReport> = {}): RefreshGameMetadataReport {
	return {
		__padmonk: 'refresh-game-metadata-report',
		jobId: 'job-1',
		productId: ID,
		surface: 'xbox-play',
		outcome: 'completed',
		changed: [],
		hadImage: false,
		...overrides,
	};
}

async function flush(): Promise<void> {
	for (let i = 0; i < 12; i++) await Promise.resolve();
}

function harness(
	currentGame: SeenGame | null = game(),
	readSeenGame?: () => Promise<SeenGame | undefined>,
	createJobId?: () => string,
) {
	const events: string[] = [];
	const tabs = {
		create: vi.fn(async (options: { url: string; active: boolean }) => {
			events.push(`create:${options.url}:${options.active}`);
			return { id: 41 };
		}),
		update: vi.fn(async (_tabId: number, options: { url: string }) => {
			events.push(`update:${options.url}`);
		}),
		remove: vi.fn(async (tabId: number) => {
			events.push(`remove:${tabId}`);
		}),
	};
	const markers: Record<string, unknown> = {};
	const session = {
		get: vi.fn(async () => ({ ...markers })),
		set: vi.fn(async (items: Record<string, unknown>) => {
			Object.assign(markers, items);
			events.push('marker');
		}),
		remove: vi.fn(async (keys: string | string[]) => {
			for (const key of Array.isArray(keys) ? keys : [keys]) delete markers[key];
			events.push(`clear:${Array.isArray(keys) ? keys.join(',') : keys}`);
		}),
	};
	const time = scheduler();
	let nextJobId = 0;
	const coordinator = new GameMetadataRefreshCoordinator({
		tabs,
		session,
		scheduler: time,
		readSeenGame: readSeenGame ?? (async () => currentGame ?? undefined),
		attemptTimeoutMs: 15,
		totalTimeoutMs: 50,
		createJobId: createJobId ?? (() => `job-${++nextJobId}`),
	});
	return { coordinator, events, tabs, session, time, markers };
}

describe('background game metadata refresh', () => {
	it('orders stored surface, stable, then preview; stable never launches', () => {
		const attempts = buildRefreshAttemptOrder(ID, game({ surface: 'play-preview' }));
		expect(attempts.map((attempt) => attempt.surface)).toEqual(['play-preview', 'xbox-play']);
		expect(attempts[1].url).toContain('/play/games/call-of-duty/');
		expect(attempts.some((attempt) => attempt.url.includes('/play/launch/'))).toBe(false);
		expect(
			buildRefreshAttemptOrder(ID, game({ slug: '' })).map((attempt) => attempt.surface),
		).toEqual(['play-preview']);
		expect(buildRefreshAttemptOrder('bad', game())).toEqual([]);
	});

	it('creates inactive about:blank, writes marker, then navigates', async () => {
		const h = harness();
		void h.coordinator.requestRefresh(ID);
		await flush();
		expect(h.events[0]).toBe('create:about:blank:false');
		expect(h.events[1]).toBe('marker');
		expect(h.events[2]).toBe('marker');
		expect(h.events[3]).toContain('update:https://www.xbox.com/en-US/play/games/call-of-duty/');
		expect(h.events[3]).toContain('padmonkRefresh=1');
	});

	it('coalesces same-product requests including read race', async () => {
		const h = harness();
		const first = h.coordinator.requestRefresh(ID);
		const second = h.coordinator.requestRefresh(ID);
		await flush();
		expect(h.tabs.create).toHaveBeenCalledTimes(1);
		const active = h.coordinator.getActiveJob(ID);
		expect(active).toMatchObject({ jobId: 'job-1', tabId: 41, surface: 'xbox-play' });
		expect(
			await h.coordinator.handleReport(report({ jobId: active?.jobId, hadImage: true }), {
				tabId: 41,
				frameId: 0,
				productId: ID,
				surface: 'xbox-play',
			}),
		).toBe(true);
		await expect(first).resolves.toEqual({ status: 'current' });
		await expect(second).resolves.toEqual({ status: 'current' });
	});

	it('cancels only removed product refresh and closes its owned tab', async () => {
		const h = harness();
		const pending = h.coordinator.requestRefresh(ID);
		await flush();

		h.coordinator.cancelProduct(ID);
		await expect(pending).resolves.toEqual({ status: 'failed', message: 'Refresh cancelled' });
		expect(h.tabs.remove).toHaveBeenCalledTimes(1);
		expect(h.tabs.remove).toHaveBeenCalledWith(41);
		expect(h.coordinator.getActiveJob(ID)).toBeNull();
		expect(h.coordinator.getActiveJob(OTHER_ID)).toBeNull();
	});

	it('replaces a settled job while its slow cleanup runs without losing replacement ownership', async () => {
		const h = harness(game(), undefined, () => 'shared-job');
		let nextTabId = 41;
		h.tabs.create.mockImplementation(async () => ({ id: nextTabId++ }));
		let releaseOldRemove!: () => void;
		h.tabs.remove.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					releaseOldRemove = resolve;
				}),
		);

		const first = h.coordinator.requestRefresh(ID);
		await flush();
		h.coordinator.cancelProduct(ID);
		await flush();
		expect(h.tabs.remove).toHaveBeenCalledWith(41);

		const replacement = h.coordinator.requestRefresh(ID);
		await flush();
		expect(h.coordinator.getActiveJob(ID)).toMatchObject({ jobId: 'shared-job', tabId: 42 });

		releaseOldRemove();
		await expect(first).resolves.toEqual({ status: 'failed', message: 'Refresh cancelled' });
		expect(h.coordinator.getActiveJob(ID)).toMatchObject({ jobId: 'shared-job', tabId: 42 });

		await expect(
			h.coordinator.handleReport(report({ jobId: 'shared-job', hadImage: true }), {
				tabId: 42,
				frameId: 0,
				productId: ID,
				surface: 'xbox-play',
			}),
		).resolves.toBe(true);
		await expect(replacement).resolves.toEqual({ status: 'current' });
	});

	it('keeps other product job and tab active when one product is cancelled', async () => {
		const h = harness();
		let nextTabId = 41;
		h.tabs.create.mockImplementation(async () => ({ id: nextTabId++ }));
		const removed = h.coordinator.requestRefresh(ID);
		const untouched = h.coordinator.requestRefresh(OTHER_ID);
		await flush();

		h.coordinator.cancelProduct(ID);
		await expect(removed).resolves.toEqual({ status: 'failed', message: 'Refresh cancelled' });
		expect(h.tabs.remove).toHaveBeenCalledWith(41);
		expect(h.coordinator.getActiveJob(ID)).toBeNull();
		expect(h.coordinator.getActiveJob(OTHER_ID)).toMatchObject({ jobId: 'job-2', tabId: 42 });

		await expect(
			h.coordinator.handleReport(report({ jobId: 'job-2', productId: OTHER_ID, hadImage: true }), {
				tabId: 42,
				frameId: 0,
				productId: OTHER_ID,
				surface: 'xbox-play',
			}),
		).resolves.toBe(true);
		await expect(untouched).resolves.toEqual({ status: 'current' });
	});

	it('returns updated only with current image; name-only/no-image is no-cover', async () => {
		const h = harness();
		const pending = h.coordinator.requestRefresh(ID);
		await flush();
		expect(
			await h.coordinator.handleReport(report({ changed: ['name'], hadImage: false }), {
				tabId: 41,
				frameId: 0,
				productId: ID,
				surface: 'xbox-play',
			}),
		).toBe(true);
		// Stored stable surface is deduped; preview becomes next active attempt.
		await flush();
		expect(
			await h.coordinator.handleReport(
				report({ surface: 'play-preview', changed: ['name'], hadImage: false }),
				{
					tabId: 41,
					frameId: 0,
					productId: ID,
					surface: 'play-preview',
				},
			),
		).toBe(true);
		await expect(pending).resolves.toEqual({ status: 'no-cover' });
	});

	it('fails when completion reports metadata persistence failure', async () => {
		const h = harness();
		const pending = h.coordinator.requestRefresh(ID);
		await flush();
		await expect(
			h.coordinator.handleReport(
				{
					__padmonk: 'refresh-game-metadata-report',
					jobId: 'job-1',
					productId: ID,
					surface: 'xbox-play',
					outcome: 'failed',
				},
				{ tabId: 41, frameId: 0, productId: ID, surface: 'xbox-play' },
			),
		).resolves.toBe(true);
		await expect(pending).resolves.toEqual({
			status: 'failed',
			message: 'Metadata persistence failed',
		});
	});

	it('fails rather than returning cached metadata when entry is removed before completion', async () => {
		const h = harness(null);
		let reads = 0;
		const coordinator = new GameMetadataRefreshCoordinator({
			tabs: h.tabs,
			session: h.session,
			scheduler: h.time,
			readSeenGame: async () => (++reads === 1 ? game() : undefined),
			attemptTimeoutMs: 15,
			totalTimeoutMs: 50,
			createJobId: () => 'job-1',
		});
		const pending = coordinator.requestRefresh(ID);
		await flush();
		const removed = await coordinator.handleReport(report({ hadImage: true }), {
			tabId: 41,
			frameId: 0,
			productId: ID,
			surface: 'xbox-play',
		});
		// Initial request sees game; report acceptance reread sees no entry.
		expect(removed).toBe(true);
		await expect(pending).resolves.toEqual({
			status: 'failed',
			message: 'Game no longer exists',
		});
	});

	it('rechecks active job after asynchronous report validation', async () => {
		let resolveValidation!: () => void;
		const validationGate = new Promise<void>((resolve) => {
			resolveValidation = resolve;
		});
		let reads = 0;
		const h = harness(game(), async () => {
			reads += 1;
			if (reads === 1) return game();
			await validationGate;
			return undefined;
		});
		const pending = h.coordinator.requestRefresh(ID);
		await flush();
		const accepting = h.coordinator.handleReport(report({ hadImage: true }), {
			tabId: 41,
			frameId: 0,
			productId: ID,
			surface: 'xbox-play',
		});
		await flush();
		// Tab removal wins while authority reread is pending; report cannot settle current.
		h.coordinator.handleTabRemoved(41);
		resolveValidation();
		await expect(accepting).resolves.toBe(false);
		await expect(pending).resolves.toEqual({ status: 'failed', message: 'Refresh tab closed' });
	});

	it('returns updated/current from current trusted image report', async () => {
		const updated = harness();
		const pendingUpdated = updated.coordinator.requestRefresh(ID);
		await flush();
		await updated.coordinator.handleReport(
			report({ changed: ['cover', 'surface'], hadImage: true }),
			{
				tabId: 41,
				frameId: 0,
				productId: ID,
				surface: 'xbox-play',
			},
		);
		await expect(pendingUpdated).resolves.toEqual({
			status: 'updated',
			changed: ['cover', 'surface'],
		});

		const current = harness();
		const pendingCurrent = current.coordinator.requestRefresh(ID);
		await flush();
		await current.coordinator.handleReport(report({ hadImage: true }), {
			tabId: 41,
			frameId: 0,
			productId: ID,
			surface: 'xbox-play',
		});
		await expect(pendingCurrent).resolves.toEqual({ status: 'current' });
	});

	it('arms attempt timeout only after navigation update settles', async () => {
		const h = harness();
		let releaseUpdate!: () => void;
		h.tabs.update.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					releaseUpdate = resolve;
				}),
		);
		void h.coordinator.requestRefresh(ID);
		await flush();
		expect(h.time.timers.some((timer) => timer.delay === 15)).toBe(false);
		releaseUpdate();
		await flush();
		expect(h.time.timers.some((timer) => timer.delay === 15)).toBe(true);
	});

	it('starts total timeout only after created tab is marked', async () => {
		const h = harness();
		let resolveCreate!: (tab: { id: number }) => void;
		h.tabs.create.mockImplementationOnce(
			() =>
				new Promise<{ id: number }>((resolve) => {
					resolveCreate = resolve;
				}),
		);
		void h.coordinator.requestRefresh(ID);
		await flush();
		expect(h.time.timers.some((timer) => timer.delay === 50)).toBe(false);
		resolveCreate({ id: 41 });
		await flush();
		expect(h.markers['refresh-job:41']).toBeTruthy();
		expect(h.time.timers.some((timer) => timer.delay === 50)).toBe(true);
	});

	it('ignores stale marker continuation after fallback advances', async () => {
		const h = harness();
		let markerWrites = 0;
		let releaseOldMarker!: () => void;
		h.session.set.mockImplementation(async (items: Record<string, unknown>) => {
			markerWrites += 1;
			if (markerWrites === 2) {
				await new Promise<void>((resolve) => {
					releaseOldMarker = resolve;
				});
			}
			Object.assign(h.markers, items);
			h.events.push('marker');
		});
		void h.coordinator.requestRefresh(ID);
		await flush();
		const internals = h.coordinator as unknown as {
			byProductId: Map<string, unknown>;
			advanceOrFinish(job: unknown): Promise<void>;
		};
		const advance = internals.advanceOrFinish(internals.byProductId.get(ID));
		await flush();
		// Fallback marker is serialized behind old write; it cannot be overwritten.
		expect(h.tabs.update).toHaveBeenCalledTimes(0);
		releaseOldMarker();
		await advance;
		await flush();
		expect(h.tabs.update).toHaveBeenCalledTimes(1);
		expect(h.tabs.update.mock.calls[0]?.[1].url).toContain('play.xbox.com');
		expect(h.markers['refresh-job:41']).toMatchObject({
			attemptSurface: 'play-preview',
			attemptIndex: 1,
		});
	});

	it('advances on attempt timeout and settles hard total timeout', async () => {
		const h = harness();
		const attempt = h.coordinator.requestRefresh(ID);
		await flush();
		h.time.run(15);
		await flush();
		expect(h.tabs.update).toHaveBeenCalledTimes(2);
		h.time.run(50);
		await expect(attempt).resolves.toEqual({ status: 'timeout', message: 'Refresh timed out' });
	});

	it('ignores stale attempt timeout callback after fallback starts', async () => {
		const h = harness();
		void h.coordinator.requestRefresh(ID);
		await flush();
		const staleTimeout = h.time.timers.find((timer) => timer.delay === 15);
		expect(staleTimeout).toBeDefined();
		staleTimeout?.callback();
		await flush();
		expect(h.tabs.update).toHaveBeenCalledTimes(2);
		staleTimeout?.callback();
		await flush();
		expect(h.tabs.update).toHaveBeenCalledTimes(2);
	});

	it('rejects forged wrong tab, job, product, surface, and child-frame reports', async () => {
		const h = harness();
		void h.coordinator.requestRefresh(ID);
		await flush();
		const validSender = { tabId: 41, frameId: 0, productId: ID, surface: 'xbox-play' as const };
		await expect(h.coordinator.handleReport(report(), { ...validSender, tabId: 42 })).resolves.toBe(
			false,
		);
		await expect(h.coordinator.handleReport(report({ jobId: 'other' }), validSender)).resolves.toBe(
			false,
		);
		await expect(
			h.coordinator.handleReport(report({ productId: OTHER_ID }), validSender),
		).resolves.toBe(false);
		await expect(
			h.coordinator.handleReport(report({ surface: 'play-preview' }), validSender),
		).resolves.toBe(false);
		// Actual sender URL surface must match report and active attempt; a redirect
		// cannot claim original marker surface and finish this attempt.
		await expect(
			h.coordinator.handleReport(report(), { ...validSender, surface: 'play-preview' }),
		).resolves.toBe(false);
		await expect(
			h.coordinator.handleReport(report(), { ...validSender, frameId: 1 }),
		).resolves.toBe(false);
		expect(h.coordinator.getActiveJob(ID)).not.toBeNull();
	});

	it('cleans only created tab, settles manual removal, and removes stale markers', async () => {
		const h = harness();
		const pending = h.coordinator.requestRefresh(ID);
		await flush();
		h.coordinator.handleTabRemoved(41);
		await expect(pending).resolves.toEqual({ status: 'failed', message: 'Refresh tab closed' });
		expect(h.tabs.remove).not.toHaveBeenCalled();

		h.markers['refresh-job:12'] = {
			jobId: 'stale',
			productId: ID,
			tabId: 12,
			createdAt: 1,
			attemptSurface: 'xbox-play',
		};
		h.markers['refresh-job:bad'] = { nope: true };
		await h.coordinator.cleanupStaleMarkers();
		expect(h.tabs.remove).toHaveBeenCalledWith(12);
		expect(h.tabs.remove).not.toHaveBeenCalledWith(99);
		expect(h.session.remove).toHaveBeenCalledWith('refresh-job:12');
		expect(h.session.remove).toHaveBeenCalledWith('refresh-job:bad');
	});

	it('retains unmarked ownership after marker and removal failures, then recovers by retry', async () => {
		const h = harness();
		h.session.set.mockRejectedValueOnce(new Error('session unavailable'));
		h.session.set.mockRejectedValueOnce(new Error('session unavailable'));
		h.tabs.remove.mockRejectedValueOnce(new Error('transient tabs failure'));
		const pending = h.coordinator.requestRefresh(ID);
		await flush();
		await expect(pending).resolves.toEqual({ status: 'failed', message: 'session unavailable' });
		const internals = h.coordinator as unknown as { byTabId: Map<number, unknown> };
		// No durable marker and no confirmed removal: memory ownership remains through retry.
		expect(h.markers['refresh-job:41']).toBeUndefined();
		expect(internals.byTabId.has(41)).toBe(true);
		h.time.run(250);
		await flush();
		expect(h.tabs.remove).toHaveBeenCalledTimes(2);
		expect(internals.byTabId.has(41)).toBe(false);
		expect(h.markers['refresh-job:41']).toBeUndefined();
	});

	it('retains marker on retryable removal failure, clears it on confirmed missing tab', async () => {
		const retryable = harness();
		const pendingRetryable = retryable.coordinator.requestRefresh(ID);
		await flush();
		retryable.tabs.remove.mockRejectedValueOnce(new Error('transient tabs failure'));
		await retryable.coordinator.handleReport(report({ hadImage: true }), {
			tabId: 41,
			frameId: 0,
			productId: ID,
			surface: 'xbox-play',
		});
		await pendingRetryable;
		expect(retryable.markers['refresh-job:41']).toBeTruthy();
		expect(retryable.events.indexOf('clear:refresh-job:41')).toBe(-1);

		const missing = harness();
		const pendingMissing = missing.coordinator.requestRefresh(ID);
		await flush();
		missing.tabs.remove.mockRejectedValueOnce(new Error('No tab with id: 41.'));
		await missing.coordinator.handleReport(report({ hadImage: true }), {
			tabId: 41,
			frameId: 0,
			productId: ID,
			surface: 'xbox-play',
		});
		await pendingMissing;
		expect(missing.markers['refresh-job:41']).toBeUndefined();
	});

	it('retries transient tab removal with live ownership and clears marker without restart', async () => {
		const h = harness();
		const pending = h.coordinator.requestRefresh(ID);
		await flush();
		h.tabs.remove.mockRejectedValueOnce(new Error('transient tabs failure'));
		await h.coordinator.handleReport(report({ hadImage: true, imageKind: 'poster' }), {
			tabId: 41,
			frameId: 0,
			productId: ID,
			surface: 'xbox-play',
		});
		await pending;
		const internals = h.coordinator as unknown as { byTabId: Map<number, unknown> };
		expect(internals.byTabId.has(41)).toBe(true);
		expect(h.markers['refresh-job:41']).toBeTruthy();
		h.time.run(250);
		await flush();
		expect(h.tabs.remove).toHaveBeenCalledTimes(2);
		expect(internals.byTabId.has(41)).toBe(false);
		expect(h.markers['refresh-job:41']).toBeUndefined();
	});

	it('keeps restart marker after bounded tab removal retries exhaust', async () => {
		const h = harness();
		const pending = h.coordinator.requestRefresh(ID);
		await flush();
		h.tabs.remove.mockRejectedValue(new Error('transient tabs failure'));
		await h.coordinator.handleReport(report({ hadImage: true, imageKind: 'poster' }), {
			tabId: 41,
			frameId: 0,
			productId: ID,
			surface: 'xbox-play',
		});
		await pending;
		h.time.run(250);
		await flush();
		h.time.run(500);
		await flush();
		h.time.run(1000);
		await flush();
		const internals = h.coordinator as unknown as { byTabId: Map<number, unknown> };
		expect(h.tabs.remove).toHaveBeenCalledTimes(4);
		expect(internals.byTabId.has(41)).toBe(false);
		expect(h.markers['refresh-job:41']).toBeTruthy();
	});

	it('waits blocked marker write before cancellation removes and clears', async () => {
		const h = harness();
		let releaseMarker!: () => void;
		h.session.set.mockImplementationOnce(
			(items: Record<string, unknown>) =>
				new Promise<void>((resolve) => {
					releaseMarker = () => {
						Object.assign(h.markers, items);
						h.events.push('marker');
						resolve();
					};
				}),
		);
		const pending = h.coordinator.requestRefresh(ID);
		await flush();
		h.coordinator.cancelProduct(ID);
		await flush();
		expect(h.tabs.remove).not.toHaveBeenCalled();
		releaseMarker();
		await expect(pending).resolves.toEqual({ status: 'failed', message: 'Refresh cancelled' });
		expect(h.events.indexOf('marker')).toBeLessThan(h.events.indexOf('remove:41'));
		expect(h.events.indexOf('remove:41')).toBeLessThan(h.events.indexOf('clear:refresh-job:41'));
		expect(h.markers['refresh-job:41']).toBeUndefined();
	});

	it('keeps tile result while seeking later poster, then finishes poster early', async () => {
		const h = harness();
		const pending = h.coordinator.requestRefresh(ID);
		await flush();
		await h.coordinator.handleReport(report({ hadImage: true, imageKind: 'tile' }), {
			tabId: 41,
			frameId: 0,
			productId: ID,
			surface: 'xbox-play',
		});
		await flush();
		expect(h.coordinator.getActiveJob(ID)?.surface).toBe('play-preview');
		await h.coordinator.handleReport(
			report({ surface: 'play-preview', hadImage: true, imageKind: 'poster', changed: ['cover'] }),
			{ tabId: 41, frameId: 0, productId: ID, surface: 'play-preview' },
		);
		await expect(pending).resolves.toEqual({ status: 'updated', changed: ['cover'] });
	});

	it('returns tile result when every refresh surface exhausts without poster', async () => {
		const h = harness();
		const pending = h.coordinator.requestRefresh(ID);
		await flush();
		await h.coordinator.handleReport(report({ hadImage: true, imageKind: 'tile' }), {
			tabId: 41,
			frameId: 0,
			productId: ID,
			surface: 'xbox-play',
		});
		await flush();
		await h.coordinator.handleReport(
			report({ surface: 'play-preview', hadImage: true, imageKind: 'tile' }),
			{ tabId: 41, frameId: 0, productId: ID, surface: 'play-preview' },
		);
		await expect(pending).resolves.toEqual({ status: 'current' });
	});

	it('persists active attempt surface before fallback and restores whoami after restart', async () => {
		const h = harness();
		void h.coordinator.requestRefresh(ID);
		await flush();
		expect(h.markers['refresh-job:41']).toMatchObject({ attemptSurface: 'xbox-play' });
		h.time.run(15);
		await flush();
		expect(h.markers['refresh-job:41']).toMatchObject({ attemptSurface: 'play-preview' });
		expect(await h.coordinator.getWhoamiContext(41, 0)).toMatchObject({
			jobId: 'job-1',
			productId: ID,
			attemptSurface: 'play-preview',
		});
		const restarted = new GameMetadataRefreshCoordinator({
			tabs: h.tabs,
			session: h.session,
			scheduler: h.time,
			readSeenGame: async () => game(),
		});
		expect(await restarted.getWhoamiContext(41, 0)).toMatchObject({
			jobId: 'job-1',
			attemptSurface: 'play-preview',
		});
	});

	it('clears stale marker only after remove succeeds or tab is confirmed missing', async () => {
		const h = harness();
		h.markers['refresh-job:12'] = {
			jobId: 'stale',
			productId: ID,
			tabId: 12,
			createdAt: 1,
			attemptSurface: 'xbox-play',
		};
		h.tabs.remove.mockRejectedValueOnce(new Error('transient tabs failure'));
		await h.coordinator.cleanupStaleMarkers();
		expect(h.markers['refresh-job:12']).toBeTruthy();
		h.tabs.remove.mockRejectedValueOnce(new Error('No tab with id: 12.'));
		await h.coordinator.cleanupStaleMarkers();
		expect(h.markers['refresh-job:12']).toBeUndefined();
	});

	it('surfaces session snapshot failure instead of claiming stale cleanup succeeded', async () => {
		const h = harness();
		h.session.get.mockRejectedValueOnce(new Error('session unavailable'));
		await expect(h.coordinator.cleanupStaleMarkers()).rejects.toThrow('session unavailable');
	});

	it('parses only valid stale session markers', () => {
		expect(
			parseRefreshSessionMarker({
				jobId: 'job',
				productId: ID,
				tabId: 12,
				createdAt: 1,
				attemptSurface: 'xbox-play',
			}),
		).toEqual({
			jobId: 'job',
			productId: ID,
			tabId: 12,
			createdAt: 1,
			attemptSurface: 'xbox-play',
			attemptIndex: 0,
		});

		expect(
			parseRefreshSessionMarker({ jobId: '', productId: ID, tabId: 12, createdAt: 1 }),
		).toBeNull();
	});

	it('does not create a refresh tab for unknown product', async () => {
		const h = harness(null);
		await expect(h.coordinator.requestRefresh(ID)).resolves.toEqual({
			status: 'failed',
			message: 'Unknown product',
		});
		expect(h.tabs.create).not.toHaveBeenCalled();
	});
});
