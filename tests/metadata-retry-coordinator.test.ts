import { describe, expect, it } from 'vitest';
import { MetadataRetryCoordinator } from '../src/content/metadata-retry-coordinator';
import { normalizeProfilesState, observeSeenGame } from '../src/core/profiles';

describe('metadata retry coordinator', () => {
	it('calls the default browser scheduler with the global receiver', () => {
		const original = globalThis.setTimeout;
		let receiver: unknown;
		let callback: (() => void) | undefined;
		globalThis.setTimeout = function (this: typeof globalThis, fn: TimerHandler): number {
			receiver = this;
			callback = fn as () => void;
			return 1;
		} as typeof setTimeout;
		try {
			const retries = new MetadataRetryCoordinator();
			expect(retries.scheduleRetry('GAME1', true, () => undefined)).toBe(true);
			expect(receiver).toBe(globalThis);
			expect(callback).toBeTypeOf('function');
		} finally {
			globalThis.setTimeout = original;
		}
	});

	it('re-observes late title metadata after initial touch-only observation', () => {
		const scheduled: Array<() => void> = [];
		const retries = new MetadataRetryCoordinator(3, 1, (callback) => scheduled.push(callback));
		let state = observeSeenGame(normalizeProfilesState(undefined), 'GAME1', {
			slug: 'halo-infinite',
			touchLastSeen: true,
		});
		const firstSeen = state.seenGames.GAME1.lastSeen;
		let lateTitle = '';

		expect(
			retries.scheduleRetry('GAME1', true, () => {
				state = observeSeenGame(state, 'GAME1', {
					...(lateTitle ? { name: lateTitle } : {}),
					touchLastSeen: false,
				});
			}),
		).toBe(true);
		lateTitle = 'Halo Infinite';
		scheduled.shift()?.();

		expect(state.seenGames.GAME1).toMatchObject({ name: 'Halo Infinite', lastSeen: firstSeen });
	});

	it('bounds retries and coalesces duplicate scheduling while timer is pending', () => {
		const scheduled: Array<() => void> = [];
		const retries = new MetadataRetryCoordinator(2, 1, (callback) => scheduled.push(callback));
		const resolve = (): void => undefined;

		expect(retries.scheduleRetry('GAME1', true, resolve)).toBe(true);
		expect(retries.scheduleRetry('GAME1', true, resolve)).toBe(false);
		scheduled.shift()?.();
		expect(retries.scheduleRetry('GAME1', true, resolve)).toBe(true);
		scheduled.shift()?.();
		expect(retries.scheduleRetry('GAME1', true, resolve)).toBe(false);
	});

	it('cancels pending timer when metadata completes', () => {
		const scheduled = new Map<number, () => void>();
		const cancelled: number[] = [];
		let nextTimer = 0;
		let resolves = 0;
		const retries = new MetadataRetryCoordinator(
			3,
			1,
			(callback) => {
				const timer = nextTimer++;
				scheduled.set(timer, callback);
				return timer;
			},
			(timer) => {
				cancelled.push(timer as number);
				scheduled.delete(timer as number);
			},
		);

		expect(retries.scheduleRetry('GAME1', true, () => resolves++)).toBe(true);
		retries.complete('GAME1');

		expect(cancelled).toEqual([0]);
		expect(scheduled.get(0)).toBeUndefined();
		expect(resolves).toBe(0);
		expect(retries.scheduleRetry('GAME1', true, () => resolves++)).toBe(true);
	});
});
