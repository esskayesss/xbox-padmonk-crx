// Deferred, site-respectful pointer-lock coordinator.
//
// Coordinates Padmonk's pointer-lock requests with Xbox Cloud Gaming's own
// MouseAndKeyboardManager so Padmonk never steals transient user activation,
// never exits a site-owned lock, and backs off cleanly after errors.

export interface PointerLockEnv {
	getPointerLockElement(): Element | null;
	getLockTarget?(): Element | null;
	requestPointerLock(unadjusted?: boolean): Promise<void> | void;
	exitPointerLock(): void;
	isFullscreen?(): boolean;
	lockEscapeKey?(): Promise<void> | void;
	unlockKeyboard?(): void;
	now(): number;
	setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
	clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

export interface PointerLockCoordinatorOptions {
	/** Live eligibility check (enabled && lockPointerOnClick && !overlayOpen && !blockingDialog). */
	canRequestLock(): boolean;
	/** Whether Escape is locked in fullscreen (defaults to true). */
	shouldLockEscape?(): boolean;
	/** Whether to request raw unaccelerated movement (`unadjustedMovement: true`) when locking pointer. */
	useRawMouseInput?(): boolean;
	/** Delay before requesting lock after user click, allowing page handlers to settle (default: 150ms). */
	deferMs?: number;
	/** Cooldown duration after pointerlockerror or rejection (default: 2000ms). */
	backoffMs?: number;
	env?: PointerLockEnv;
}

import type { PointerLockDiagnostics } from '../shared/diagnostics';

export type { PointerLockDiagnostics };

export interface PointerLockCoordinator {
	/** Schedule a deferred lock attempt (runs after page pointerup/click + settle window). */
	scheduleDeferredLock(): void;
	/** Cancel any queued deferred lock attempt. */
	cancelPending(): void;
	/** Sync ownership state on document pointerlockchange; returns whether any pointer lock is active. */
	handlePointerLockChange(): boolean;
	/** Re-sync Escape keyboard lock when fullscreen state changes. */
	handleFullscreenChange(): void;
	/** Record pointerlockerror and engage backoff window. */
	handlePointerLockError(): void;
	/** Exit pointer lock ONLY if Padmonk owns the current lock. */
	exitOwnLock(): void;
	/** True when Padmonk initiated the currently active pointer lock. */
	ownsLock(): boolean;
	/** True when any element holds pointer lock (site-owned or Padmonk-owned). */
	isLocked(): boolean;
	/** True when the document is currently in JS-initiated fullscreen. */
	isFullscreen(): boolean;
	/** Local-only diagnostic counters and target state for bug reports. */
	getDiagnostics(): PointerLockDiagnostics;
}

function isTopFrameWindow(): boolean {
	try {
		return window.top === window;
	} catch {
		return false;
	}
}

function defaultEnv(): PointerLockEnv {
	return {
		getPointerLockElement: () => document.pointerLockElement,
		getLockTarget: () => document.documentElement,
		requestPointerLock: (unadjusted = false) => {
			const target = document.documentElement;
			if (!unadjusted) return target.requestPointerLock?.() as Promise<void> | void;
			try {
				const maybePromise = target.requestPointerLock?.({
					unadjustedMovement: true,
				} as PointerLockOptions) as Promise<void> | undefined;
				if (isPromiseLike(maybePromise)) {
					return maybePromise.catch((error: unknown) => {
						const name = errorNameOf(error);
						if (name === 'NotSupportedError' || name === 'TypeError') {
							return target.requestPointerLock?.() as Promise<void> | void;
						}
						throw error;
					});
				}
				return maybePromise;
			} catch (error: unknown) {
				const name = errorNameOf(error);
				if (name === 'NotSupportedError' || name === 'TypeError') {
					return target.requestPointerLock?.() as Promise<void> | void;
				}
				throw error;
			}
		},
		exitPointerLock: () => {
			document.exitPointerLock?.();
		},
		isFullscreen: () =>
			(document.fullscreenElement ??
				(document as Document & { webkitFullscreenElement?: Element | null })
					.webkitFullscreenElement ??
				null) !== null,
		lockEscapeKey: () => {
			if (!isTopFrameWindow()) return;
			const nav = navigator as Navigator & {
				keyboard?: { lock?: (keys: string[]) => Promise<void> | void };
			};
			if (!nav.keyboard?.lock) return Promise.reject(new Error('Unsupported'));
			return nav.keyboard.lock(['Escape']);
		},
		unlockKeyboard: () => {
			if (!isTopFrameWindow()) return;
			const nav = navigator as Navigator & {
				keyboard?: { unlock?: () => void };
			};
			nav.keyboard?.unlock?.();
		},
		now: () => performance.now(),
		setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
		clearTimeout: (id) => globalThis.clearTimeout(id),
	};
}

function isPromiseLike(value: unknown): value is Promise<void> {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as Promise<void>).then === 'function'
	);
}

function errorNameOf(error: unknown, fallback = 'Error'): string {
	if (typeof error === 'object' && error !== null) {
		const name = (error as { name?: unknown }).name;
		if (typeof name === 'string' && name.trim().length > 0 && name.trim() !== 'Error') {
			return name.trim().slice(0, 80);
		}
	}
	if (error instanceof Error && error.message.trim().length > 0) {
		return error.message.trim().slice(0, 80);
	}
	return fallback;
}

/** Create a pointer-lock coordinator scoped to one document. */
export function createPointerLockCoordinator(
	options: PointerLockCoordinatorOptions,
): PointerLockCoordinator {
	const env = options.env ?? defaultEnv();
	const deferMs = options.deferMs ?? 150;
	const backoffMs = options.backoffMs ?? 2000;

	let pendingTimer: ReturnType<typeof setTimeout> | undefined;
	let requestToken = 0;
	let requestInFlight = false;
	let exitRequestedWhileInFlight = false;
	let ownLock = false;
	let ownKeyboardLock = false;
	let keyboardLockTimer: ReturnType<typeof setTimeout> | undefined;
	let keyboardLockRetryTimer: ReturnType<typeof setTimeout> | undefined;
	let keyboardLockToken = 0;
	let lastKeyboardLockError: string | null = null;
	let blockedUntil = -Infinity;
	let lockRequestCount = 0;
	let lockErrorCount = 0;
	let lastLockError: string | null = null;
	let attemptErrored = false;

	function cancelPending(): void {
		if (pendingTimer !== undefined) {
			env.clearTimeout(pendingTimer);
			pendingTimer = undefined;
		}
	}

	function cancelKeyboardLockTimer(): void {
		if (keyboardLockTimer !== undefined) {
			env.clearTimeout(keyboardLockTimer);
			keyboardLockTimer = undefined;
		}
		if (keyboardLockRetryTimer !== undefined) {
			env.clearTimeout(keyboardLockRetryTimer);
			keyboardLockRetryTimer = undefined;
		}
	}

	function unlockOwnKeyboardLock(): void {
		cancelKeyboardLockTimer();
		keyboardLockToken += 1;
		if (!ownKeyboardLock) return;
		ownKeyboardLock = false;
		try {
			env.unlockKeyboard?.();
		} catch {
			/* ignore */
		}
	}

	function requestEscapeKeyboardLock(token: number): void {
		if (
			token !== keyboardLockToken ||
			!ownLock ||
			!env.isFullscreen?.() ||
			!(options.shouldLockEscape?.() ?? true)
		) {
			return;
		}
		ownKeyboardLock = true;
		let locked: Promise<void> | void;
		try {
			locked = env.lockEscapeKey?.();
		} catch (error: unknown) {
			if (token === keyboardLockToken) {
				ownKeyboardLock = false;
				lastKeyboardLockError = errorNameOf(error);
			}
			return;
		}
		if (isPromiseLike(locked)) {
			void locked.then(
				() => {
					if (token === keyboardLockToken) lastKeyboardLockError = null;
				},
				(error: unknown) => {
					if (token === keyboardLockToken) {
						ownKeyboardLock = false;
						lastKeyboardLockError = errorNameOf(error);
					}
				},
			);
		} else {
			lastKeyboardLockError = null;
		}
	}

	function syncKeyboardLock(): void {
		cancelKeyboardLockTimer();
		if (!ownLock || !env.isFullscreen?.() || !(options.shouldLockEscape?.() ?? true)) {
			unlockOwnKeyboardLock();
			return;
		}
		if (!env.lockEscapeKey) return;
		const token = ++keyboardLockToken;
		// Defer one macrotask so this runs after page pointerlockchange handlers
		// (e.g. play.xbox.com calling navigator.keyboard.unlock() on foreign locks),
		// and re-assert once at 100ms in case React effects unlock asynchronously.
		keyboardLockTimer = env.setTimeout(() => {
			keyboardLockTimer = undefined;
			requestEscapeKeyboardLock(token);
		}, 0);
		keyboardLockRetryTimer = env.setTimeout(() => {
			keyboardLockRetryTimer = undefined;
			requestEscapeKeyboardLock(token);
		}, 100);
	}

	function engageBackoff(reason?: string): void {
		unlockOwnKeyboardLock();
		requestInFlight = false;
		exitRequestedWhileInFlight = false;
		ownLock = false;
		blockedUntil = env.now() + backoffMs;
		if (!attemptErrored) lockErrorCount += 1;
		if (reason) lastLockError = reason;
		attemptErrored = true;
	}

	function isOwnElementLocked(): boolean {
		const current = env.getPointerLockElement();
		if (current === null) return false;
		if (env.getLockTarget) return current === env.getLockTarget();
		return true;
	}

	function canAttemptNow(): boolean {
		return (
			options.canRequestLock() && env.getPointerLockElement() === null && env.now() >= blockedUntil
		);
	}

	function runRequest(token: number): void {
		let result: Promise<void> | void;
		try {
			result = env.requestPointerLock(Boolean(options.useRawMouseInput?.()));
		} catch (error: unknown) {
			if (token !== requestToken) return;
			engageBackoff(errorNameOf(error));
			return;
		}

		if (!isPromiseLike(result)) {
			return;
		}

		void result.then(
			() => {
				if (exitRequestedWhileInFlight) {
					exitRequestedWhileInFlight = false;
					requestInFlight = false;
					ownLock = false;
					if (isOwnElementLocked()) {
						try {
							env.exitPointerLock();
						} catch {
							/* ignore */
						}
					}
					return;
				}
				if (token !== requestToken) return;
				requestInFlight = false;
				ownLock = isOwnElementLocked();
				if (ownLock) syncKeyboardLock();
			},
			(error: unknown) => {
				if (token !== requestToken) return;
				engageBackoff(errorNameOf(error));
			},
		);
	}

	function attemptLock(): void {
		pendingTimer = undefined;
		if (!canAttemptNow()) return;
		requestInFlight = true;
		exitRequestedWhileInFlight = false;
		attemptErrored = false;
		lockRequestCount += 1;
		const token = ++requestToken;
		runRequest(token);
	}

	function scheduleDeferredLock(): void {
		cancelPending();
		if (!canAttemptNow()) return;
		pendingTimer = env.setTimeout(attemptLock, deferMs);
	}

	function handlePointerLockChange(): boolean {
		const locked = env.getPointerLockElement() !== null;
		if (locked) {
			cancelPending();
			if (exitRequestedWhileInFlight && isOwnElementLocked()) {
				unlockOwnKeyboardLock();
				exitRequestedWhileInFlight = false;
				requestInFlight = false;
				ownLock = false;
				try {
					env.exitPointerLock();
				} catch {
					/* ignore */
				}
				return false;
			}
			if (requestInFlight && isOwnElementLocked()) {
				ownLock = true;
				requestInFlight = false;
				syncKeyboardLock();
			}
		} else {
			unlockOwnKeyboardLock();
			requestToken += 1;
			ownLock = false;
			requestInFlight = false;
			exitRequestedWhileInFlight = false;
		}
		return locked;
	}

	function handleFullscreenChange(): void {
		syncKeyboardLock();
	}

	function handlePointerLockError(): void {
		cancelPending();
		requestToken += 1;
		const preserveSpecificReason = attemptErrored && lastLockError !== null;
		engageBackoff(preserveSpecificReason ? undefined : 'pointerlockerror');
	}

	function exitOwnLock(): void {
		cancelPending();
		unlockOwnKeyboardLock();
		if (requestInFlight) {
			exitRequestedWhileInFlight = true;
			requestToken += 1;
		}
		if (!ownLock || env.getPointerLockElement() === null) return;
		try {
			env.exitPointerLock();
		} catch {
			/* ignore */
		}
	}

	function getDiagnostics(): PointerLockDiagnostics {
		const lockEl = env.getPointerLockElement();
		const tag =
			lockEl && typeof (lockEl as { tagName?: unknown }).tagName === 'string'
				? (lockEl as { tagName: string }).tagName.toLowerCase()
				: null;
		return {
			locked: lockEl !== null,
			ownsLock: ownLock,
			lockTargetTag: tag,
			lockRequestCount,
			lockErrorCount,
			lastLockError,
			keyboardLocked: ownKeyboardLock,
			lastKeyboardLockError,
		};
	}

	return {
		scheduleDeferredLock,
		cancelPending,
		handlePointerLockChange,
		handleFullscreenChange,
		handlePointerLockError,
		exitOwnLock,
		ownsLock: () => ownLock,
		isLocked: () => env.getPointerLockElement() !== null,
		isFullscreen: () => Boolean(env.isFullscreen?.()),
		getDiagnostics,
	};
}
