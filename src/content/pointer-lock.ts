// Deferred, site-respectful pointer-lock coordinator.
//
// Coordinates Padmonk's pointer-lock requests with Xbox Cloud Gaming's own
// MouseAndKeyboardManager so Padmonk never steals transient user activation,
// never exits a site-owned lock, and backs off cleanly after errors.

export interface PointerLockEnv {
	getPointerLockElement(): Element | null;
	getLockTarget?(): Element | null;
	requestPointerLock(options?: { unadjustedMovement?: boolean }): Promise<void> | void;
	exitPointerLock(): void;
	now(): number;
	setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
	clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

export interface PointerLockCoordinatorOptions {
	/** Live eligibility check (enabled && lockPointerOnClick && !overlayOpen && !blockingDialog). */
	canRequestLock(): boolean;
	/** Delay before requesting lock after user click, allowing page handlers to settle (default: 150ms). */
	deferMs?: number;
	/** Cooldown duration after pointerlockerror or rejection (default: 2000ms). */
	backoffMs?: number;
	env?: PointerLockEnv;
}

export interface PointerLockDiagnostics {
	locked: boolean;
	ownsLock: boolean;
	lockTargetTag: string | null;
	lockRequestCount: number;
	lockErrorCount: number;
	lastLockError: string | null;
}

export interface PointerLockCoordinator {
	/** Schedule a deferred lock attempt (runs after page pointerup/click + settle window). */
	scheduleDeferredLock(): void;
	/** Cancel any queued deferred lock attempt. */
	cancelPending(): void;
	/** Sync ownership state on document pointerlockchange; returns whether any pointer lock is active. */
	handlePointerLockChange(): boolean;
	/** Record pointerlockerror and engage backoff window. */
	handlePointerLockError(): void;
	/** Exit pointer lock ONLY if Padmonk owns the current lock. */
	exitOwnLock(): void;
	/** True when Padmonk initiated the currently active pointer lock. */
	ownsLock(): boolean;
	/** True when any element holds pointer lock (site-owned or Padmonk-owned). */
	isLocked(): boolean;
	/** Local-only diagnostic counters and target state for bug reports. */
	getDiagnostics(): PointerLockDiagnostics;
}

function defaultEnv(): PointerLockEnv {
	return {
		getPointerLockElement: () => document.pointerLockElement,
		getLockTarget: () => document.documentElement,
		requestPointerLock: (options) =>
			options
				? (document.documentElement.requestPointerLock?.(options) as Promise<void> | void)
				: (document.documentElement.requestPointerLock?.() as Promise<void> | void),
		exitPointerLock: () => {
			document.exitPointerLock?.();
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

function isNotSupportedError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { name?: unknown }).name === 'NotSupportedError'
	);
}

function errorNameOf(error: unknown, fallback = 'Error'): string {
	if (typeof error === 'object' && error !== null) {
		const name = (error as { name?: unknown }).name;
		if (typeof name === 'string' && name.trim().length > 0) return name.trim().slice(0, 80);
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
	let awaitingOptionsFallback = false;
	let exitRequestedWhileInFlight = false;
	let ownLock = false;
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

	function engageBackoff(reason?: string): void {
		requestInFlight = false;
		awaitingOptionsFallback = false;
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

	function runRequest(token: number, useOptions: boolean): void {
		let result: Promise<void> | void;
		awaitingOptionsFallback = useOptions;
		try {
			result = useOptions
				? env.requestPointerLock({ unadjustedMovement: true })
				: env.requestPointerLock();
		} catch (error: unknown) {
			awaitingOptionsFallback = false;
			if (token !== requestToken) return;
			if (useOptions && isNotSupportedError(error)) {
				runRequest(token, false);
				return;
			}
			engageBackoff(errorNameOf(error));
			return;
		}

		if (!isPromiseLike(result)) {
			awaitingOptionsFallback = false;
			return;
		}

		void result.then(
			() => {
				awaitingOptionsFallback = false;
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
			},
			(error: unknown) => {
				awaitingOptionsFallback = false;
				if (token !== requestToken) return;
				if (useOptions && isNotSupportedError(error)) {
					runRequest(token, false);
					return;
				}
				engageBackoff(errorNameOf(error));
			},
		);
	}

	function attemptLock(): void {
		pendingTimer = undefined;
		if (!canAttemptNow()) return;
		requestInFlight = true;
		awaitingOptionsFallback = false;
		exitRequestedWhileInFlight = false;
		attemptErrored = false;
		lockRequestCount += 1;
		const token = ++requestToken;
		runRequest(token, true);
	}

	function scheduleDeferredLock(): void {
		cancelPending();
		if (!canAttemptNow()) return;
		pendingTimer = env.setTimeout(attemptLock, deferMs);
	}

	function handlePointerLockChange(): boolean {
		const locked = env.getPointerLockElement() !== null;
		awaitingOptionsFallback = false;
		if (locked) {
			cancelPending();
			if (exitRequestedWhileInFlight && isOwnElementLocked()) {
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
			}
		} else {
			requestToken += 1;
			ownLock = false;
			requestInFlight = false;
			exitRequestedWhileInFlight = false;
		}
		return locked;
	}

	function handlePointerLockError(): void {
		if (awaitingOptionsFallback) return;
		cancelPending();
		requestToken += 1;
		const preserveSpecificReason = attemptErrored && lastLockError !== null;
		engageBackoff(preserveSpecificReason ? undefined : 'pointerlockerror');
	}

	function exitOwnLock(): void {
		cancelPending();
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
		};
	}

	return {
		scheduleDeferredLock,
		cancelPending,
		handlePointerLockChange,
		handlePointerLockError,
		exitOwnLock,
		ownsLock: () => ownLock,
		isLocked: () => env.getPointerLockElement() !== null,
		getDiagnostics,
	};
}
