import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPointerLockCoordinator, type PointerLockEnv } from '../src/content/pointer-lock';

const htmlEl = { tagName: 'HTML' } as unknown as Element;

function createHarness(initial: { canRequest?: boolean } = {}) {
	let nowMs = 1000;
	let lockedElement: Element | null = null;
	let canRequest = initial.canRequest ?? true;
	const calls: Array<{ options?: { unadjustedMovement?: boolean } }> = [];
	const exitCalls: number[] = [];
	let nextImpl: (options?: { unadjustedMovement?: boolean }) => Promise<void> | void = () => {
		lockedElement = htmlEl;
		return Promise.resolve();
	};

	const env: PointerLockEnv = {
		getPointerLockElement: () => lockedElement,
		getLockTarget: () => htmlEl,
		requestPointerLock: (options) => {
			calls.push({ options });
			return nextImpl(options);
		},
		exitPointerLock: () => {
			exitCalls.push(nowMs);
			lockedElement = null;
		},
		now: () => nowMs,
		setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
		clearTimeout: (id) => globalThis.clearTimeout(id),
	};

	const coord = createPointerLockCoordinator({
		canRequestLock: () => canRequest,
		backoffMs: 2000,
		env,
	});

	return {
		coord,
		calls,
		exitCalls,
		setNow: (ms: number) => {
			nowMs = ms;
		},
		setCanRequest: (v: boolean) => {
			canRequest = v;
		},
		setLockedElement: (el: Element | null) => {
			lockedElement = el;
		},
		setRequestImpl: (fn: typeof nextImpl) => {
			nextImpl = fn;
		},
	};
}

describe('createPointerLockCoordinator', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('defers request to next macrotask and stands down if site already locked', async () => {
		const h = createHarness();
		const videoEl = { tagName: 'VIDEO' } as unknown as Element;

		h.coord.scheduleDeferredLock();
		expect(h.calls).toHaveLength(0);

		// Site's pointerup acquires lock before deferred macrotask runs.
		h.setLockedElement(videoEl);
		expect(h.coord.handlePointerLockChange()).toBe(true);

		await vi.runAllTimersAsync();
		expect(h.calls).toHaveLength(0);
		expect(h.coord.isLocked()).toBe(true);
		expect(h.coord.ownsLock()).toBe(false);
	});

	it('stands down if canRequestLock becomes false before deferred macrotask fires', async () => {
		const h = createHarness();
		h.coord.scheduleDeferredLock();
		h.setCanRequest(false);

		await vi.runAllTimersAsync();
		expect(h.calls).toHaveLength(0);
	});

	it('requests unadjustedMovement and falls back cleanly on NotSupportedError', async () => {
		const h = createHarness();
		h.setRequestImpl((opts) => {
			if (opts?.unadjustedMovement) {
				const err = new Error('unsupported');
				err.name = 'NotSupportedError';
				return Promise.reject(err);
			}
			h.setLockedElement(htmlEl);
			return Promise.resolve();
		});

		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();

		expect(h.calls).toEqual([{ options: { unadjustedMovement: true } }, { options: undefined }]);
		expect(h.coord.ownsLock()).toBe(true);
		expect(h.coord.isLocked()).toBe(true);
	});

	it('engages 2s backoff on rejection and suppresses retries until cooldown expires', async () => {
		const h = createHarness();
		h.setRequestImpl(() => {
			const err = new Error('cooldown');
			err.name = 'SecurityError';
			return Promise.reject(err);
		});

		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.calls).toHaveLength(1);
		expect(h.coord.ownsLock()).toBe(false);

		// Within 2000ms backoff window: suppressed.
		h.setNow(2500);
		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.calls).toHaveLength(1);

		// After 2000ms backoff window: allowed again.
		h.setNow(3000);
		h.setRequestImpl(() => {
			h.setLockedElement(htmlEl);
			return Promise.resolve();
		});
		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.calls).toHaveLength(2);
		expect(h.coord.ownsLock()).toBe(true);
	});

	it('engages backoff on handlePointerLockError and cancels pending deferred lock', async () => {
		const h = createHarness();
		h.coord.scheduleDeferredLock();
		h.coord.handlePointerLockError();
		await vi.runAllTimersAsync();
		expect(h.calls).toHaveLength(0);

		h.setNow(2000);
		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.calls).toHaveLength(0);

		h.setNow(3000);
		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.calls).toHaveLength(1);
	});

	it('exitOwnLock exits Padmonk lock but is a no-op when site owns lock', async () => {
		const h = createHarness();

		// Site-owned lock
		h.setLockedElement({ tagName: 'VIDEO' } as unknown as Element);
		expect(h.coord.handlePointerLockChange()).toBe(true);
		expect(h.coord.ownsLock()).toBe(false);
		h.coord.exitOwnLock();
		expect(h.exitCalls).toHaveLength(0);
		expect(h.coord.isLocked()).toBe(true);

		// Release site lock, then acquire Padmonk lock
		h.setLockedElement(null);
		expect(h.coord.handlePointerLockChange()).toBe(false);

		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.coord.handlePointerLockChange()).toBe(true);
		expect(h.coord.ownsLock()).toBe(true);

		h.coord.exitOwnLock();
		expect(h.exitCalls).toHaveLength(1);
		expect(h.coord.handlePointerLockChange()).toBe(false);
		expect(h.coord.ownsLock()).toBe(false);
	});

	it('waits 150ms before requesting lock and stands down if site acquires lock in between', async () => {
		const h = createHarness();
		h.coord.scheduleDeferredLock();

		await vi.advanceTimersByTimeAsync(100);
		expect(h.calls).toHaveLength(0);

		const videoEl = { tagName: 'VIDEO' } as unknown as Element;
		h.setLockedElement(videoEl);
		expect(h.coord.handlePointerLockChange()).toBe(true);

		await vi.advanceTimersByTimeAsync(100);
		expect(h.calls).toHaveLength(0);
		expect(h.coord.ownsLock()).toBe(false);

		// Clean state: verify lock actually triggers at 150ms when uncontested
		h.setLockedElement(null);
		expect(h.coord.handlePointerLockChange()).toBe(false);
		h.coord.scheduleDeferredLock();
		await vi.advanceTimersByTimeAsync(149);
		expect(h.calls).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(h.calls).toHaveLength(1);
		expect(h.coord.ownsLock()).toBe(true);
	});

	it('does not claim ownership if site locks a foreign element while Padmonk request is in flight', async () => {
		const h = createHarness();
		const videoEl = { tagName: 'VIDEO' } as unknown as Element;
		let resolveLock!: () => void;
		h.setRequestImpl(
			() =>
				new Promise<void>((resolve) => {
					resolveLock = resolve;
				}),
		);

		h.coord.scheduleDeferredLock();
		await vi.advanceTimersByTimeAsync(150);
		expect(h.calls).toHaveLength(1);

		// Site's request lands on <video> before Padmonk's promise resolves
		h.setLockedElement(videoEl);
		expect(h.coord.handlePointerLockChange()).toBe(true);
		expect(h.coord.ownsLock()).toBe(false);

		resolveLock();
		await Promise.resolve();
		expect(h.coord.ownsLock()).toBe(false);

		h.coord.exitOwnLock();
		expect(h.exitCalls).toHaveLength(0);
	});

	it('tracks local diagnostics for lock state, ownership, target tag, request count, and errors', async () => {
		const h = createHarness();
		expect(h.coord.getDiagnostics()).toEqual({
			locked: false,
			ownsLock: false,
			lockTargetTag: null,
			lockRequestCount: 0,
			lockErrorCount: 0,
			lastLockError: null,
		});

		h.setRequestImpl(() => {
			const err = new Error('denied');
			err.name = 'NotAllowedError';
			return Promise.reject(err);
		});
		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		// Browser error event firing immediately after rejection preserves NotAllowedError.
		h.coord.handlePointerLockError();
		expect(h.coord.getDiagnostics()).toEqual({
			locked: false,
			ownsLock: false,
			lockTargetTag: null,
			lockRequestCount: 1,
			lockErrorCount: 1,
			lastLockError: 'NotAllowedError',
		});

		h.setNow(5000);
		h.setRequestImpl(() => {
			h.setLockedElement(htmlEl);
			return Promise.resolve();
		});
		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.coord.getDiagnostics()).toEqual({
			locked: true,
			ownsLock: true,
			lockTargetTag: 'html',
			lockRequestCount: 2,
			lockErrorCount: 1,
			lastLockError: 'NotAllowedError',
		});
	});

	it('completes unadjustedMovement fallback even if pointerlockerror fires before NotSupportedError rejects', async () => {
		const h = createHarness();
		h.setRequestImpl((opts) => {
			if (opts?.unadjustedMovement) {
				h.coord.handlePointerLockError();
				const err = new Error('unsupported');
				err.name = 'NotSupportedError';
				return Promise.reject(err);
			}
			h.setLockedElement(htmlEl);
			return Promise.resolve();
		});

		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.calls).toEqual([{ options: { unadjustedMovement: true } }, { options: undefined }]);
		expect(h.coord.ownsLock()).toBe(true);
		expect(h.coord.getDiagnostics().lockErrorCount).toBe(0);
	});

	it('exits own lock automatically when exitOwnLock is called while requestPointerLock is in flight', async () => {
		const h = createHarness();
		let resolveLock!: () => void;
		h.setRequestImpl(
			() =>
				new Promise<void>((resolve) => {
					resolveLock = resolve;
				}),
		);

		h.coord.scheduleDeferredLock();
		await vi.advanceTimersByTimeAsync(150);
		expect(h.calls).toHaveLength(1);

		// User disables Padmonk before the lock resolves.
		h.coord.exitOwnLock();
		h.setLockedElement(htmlEl);
		resolveLock();
		await Promise.resolve();

		expect(h.exitCalls).toHaveLength(1);
		expect(h.coord.ownsLock()).toBe(false);
		expect(h.coord.isLocked()).toBe(false);
	});
});
