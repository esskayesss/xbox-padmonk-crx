import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPointerLockCoordinator, type PointerLockEnv } from '../src/content/pointer-lock';

const htmlEl = { tagName: 'HTML' } as unknown as Element;

function createHarness(
	initial: { canRequest?: boolean; fullscreen?: boolean; shouldLockEscape?: boolean } = {},
) {
	let nowMs = 1000;
	let lockedElement: Element | null = null;
	let canRequest = initial.canRequest ?? true;
	let fullscreen = initial.fullscreen ?? false;
	let shouldLockEscape = initial.shouldLockEscape ?? true;
	const calls: number[] = [];
	const exitCalls: number[] = [];
	const lockEscapeCalls: number[] = [];
	const unlockKeyboardCalls: number[] = [];
	const rawMouseCalls: boolean[] = [];
	let lockEscapeImpl: () => Promise<void> | void = () => Promise.resolve();
	let nextImpl: () => Promise<void> | void = () => {
		lockedElement = htmlEl;
		return Promise.resolve();
	};

	const env: PointerLockEnv = {
		getPointerLockElement: () => lockedElement,
		getLockTarget: () => htmlEl,
		requestPointerLock: (unadjusted = false) => {
			calls.push(nowMs);
			rawMouseCalls.push(unadjusted);
			return nextImpl();
		},
		exitPointerLock: () => {
			exitCalls.push(nowMs);
			lockedElement = null;
		},
		isFullscreen: () => fullscreen,
		lockEscapeKey: () => {
			lockEscapeCalls.push(nowMs);
			return lockEscapeImpl();
		},
		unlockKeyboard: () => {
			unlockKeyboardCalls.push(nowMs);
		},
		now: () => nowMs,
		setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
		clearTimeout: (id) => globalThis.clearTimeout(id),
	};

	const coord = createPointerLockCoordinator({
		canRequestLock: () => canRequest,
		shouldLockEscape: () => shouldLockEscape,
		backoffMs: 2000,
		env,
	});

	return {
		coord,
		calls,
		exitCalls,
		lockEscapeCalls,
		unlockKeyboardCalls,
		rawMouseCalls,
		setNow: (ms: number) => {
			nowMs = ms;
		},
		setCanRequest: (v: boolean) => {
			canRequest = v;
		},
		setFullscreen: (v: boolean) => {
			fullscreen = v;
		},
		setShouldLockEscape: (v: boolean) => {
			shouldLockEscape = v;
		},
		setLockEscapeImpl: (fn: () => Promise<void> | void) => {
			lockEscapeImpl = fn;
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

	it('requests standard pointer lock without options so OS acceleration stays active', async () => {
		const h = createHarness();
		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();

		expect(h.calls).toHaveLength(1);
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
			keyboardLocked: false,
			lastKeyboardLockError: null,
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
			keyboardLocked: false,
			lastKeyboardLockError: null,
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
			keyboardLocked: false,
			lastKeyboardLockError: null,
		});
	});

	it('surfaces message for generic Error rejections on keyboard lock', async () => {
		const h = createHarness({ fullscreen: true });
		h.setLockEscapeImpl(() => Promise.reject(new Error('Unsupported')));

		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();

		expect(h.coord.getDiagnostics()).toMatchObject({
			keyboardLocked: false,
			lastKeyboardLockError: 'Unsupported',
		});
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

	it('locks Escape key during fullscreen own pointer lock, re-asserts at 100ms, and cancels pending retry on exit', async () => {
		const h = createHarness({ fullscreen: true });

		h.coord.scheduleDeferredLock();
		await vi.advanceTimersByTimeAsync(150);
		// Deferred one tick so site handlers run first.
		expect(h.lockEscapeCalls).toHaveLength(0);

		await vi.advanceTimersByTimeAsync(1);
		expect(h.lockEscapeCalls).toHaveLength(1);
		expect(h.coord.getDiagnostics().keyboardLocked).toBe(true);
		expect(h.unlockKeyboardCalls).toHaveLength(0);

		// Re-asserts once at 100ms in case page React effects unlocked asynchronously.
		await vi.advanceTimersByTimeAsync(100);
		expect(h.lockEscapeCalls).toHaveLength(2);

		h.coord.exitOwnLock();
		expect(h.unlockKeyboardCalls).toHaveLength(1);
		expect(h.coord.getDiagnostics().keyboardLocked).toBe(false);
		expect(h.exitCalls).toHaveLength(1);

		// Cancel 100ms retry if exitOwnLock occurs before it fires.
		h.coord.scheduleDeferredLock();
		await vi.advanceTimersByTimeAsync(151);
		expect(h.lockEscapeCalls).toHaveLength(3);
		h.coord.exitOwnLock();
		await vi.advanceTimersByTimeAsync(200);
		expect(h.lockEscapeCalls).toHaveLength(3);

		// Re-lock while fullscreen, then leave fullscreen.
		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.lockEscapeCalls).toHaveLength(5);

		h.setFullscreen(false);
		h.coord.handleFullscreenChange();
		expect(h.unlockKeyboardCalls).toHaveLength(3);
	});

	it('acquires Escape lock when entering fullscreen while already holding own pointer lock', async () => {
		const h = createHarness({ fullscreen: false });
		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.coord.ownsLock()).toBe(true);
		expect(h.coord.isFullscreen()).toBe(false);
		expect(h.lockEscapeCalls).toHaveLength(0);

		h.setFullscreen(true);
		h.coord.handleFullscreenChange();
		expect(h.coord.isFullscreen()).toBe(true);
		await vi.advanceTimersByTimeAsync(1);
		expect(h.lockEscapeCalls).toHaveLength(1);
	});

	it('never calls lockEscapeKey or unlockKeyboard for site-owned pointer lock', async () => {
		const h = createHarness({ fullscreen: true });
		const videoEl = { tagName: 'VIDEO' } as unknown as Element;
		h.setLockedElement(videoEl);
		h.coord.handlePointerLockChange();
		await vi.runAllTimersAsync();
		expect(h.lockEscapeCalls).toHaveLength(0);

		h.coord.handleFullscreenChange();
		await vi.runAllTimersAsync();
		h.setLockedElement(null);
		h.coord.handlePointerLockChange();
		expect(h.unlockKeyboardCalls).toHaveLength(0);
	});

	it('records lastKeyboardLockError on rejection without engaging pointer-lock backoff', async () => {
		const h = createHarness({ fullscreen: true });
		h.setLockEscapeImpl(() => {
			const err = new Error('denied');
			err.name = 'NotAllowedError';
			return Promise.reject(err);
		});

		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();

		expect(h.lockEscapeCalls).toHaveLength(2);
		expect(h.coord.ownsLock()).toBe(true);
		expect(h.coord.getDiagnostics()).toMatchObject({
			lockErrorCount: 0,
			keyboardLocked: false,
			lastKeyboardLockError: 'NotAllowedError',
		});

		// Since lockEscapeKey rejected, exitOwnLock does not call unlockKeyboard unnecessarily.
		h.coord.exitOwnLock();
		expect(h.unlockKeyboardCalls).toHaveLength(0);
	});

	it('skips lockEscapeKey in fullscreen when shouldLockEscape is false and unlocks when toggled off', async () => {
		const h = createHarness({ fullscreen: true, shouldLockEscape: false });

		h.coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(h.coord.ownsLock()).toBe(true);
		expect(h.lockEscapeCalls).toHaveLength(0);
		expect(h.coord.getDiagnostics().keyboardLocked).toBe(false);

		h.setShouldLockEscape(true);
		h.coord.handleFullscreenChange();
		await vi.advanceTimersByTimeAsync(1);
		expect(h.lockEscapeCalls).toHaveLength(1);
		expect(h.coord.getDiagnostics().keyboardLocked).toBe(true);

		h.setShouldLockEscape(false);
		h.coord.handleFullscreenChange();
		expect(h.unlockKeyboardCalls).toHaveLength(1);
		expect(h.coord.getDiagnostics().keyboardLocked).toBe(false);
	});

	it('forwards useRawMouseInput preference to requestPointerLock', async () => {
		let raw = false;
		const seen: boolean[] = [];
		const env: PointerLockEnv = {
			getPointerLockElement: () => null,
			getLockTarget: () => htmlEl,
			requestPointerLock: (unadjusted = false) => {
				seen.push(unadjusted);
				return Promise.resolve();
			},
			exitPointerLock: () => {},
			now: () => 1000,
			setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
			clearTimeout: (id) => globalThis.clearTimeout(id),
		};
		const coord = createPointerLockCoordinator({
			canRequestLock: () => true,
			useRawMouseInput: () => raw,
			env,
		});

		coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		raw = true;
		coord.scheduleDeferredLock();
		await vi.runAllTimersAsync();
		expect(seen).toEqual([false, true]);
	});
});
