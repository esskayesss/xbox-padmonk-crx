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
	let ownLock = false;
	let blockedUntil = -Infinity;

	function cancelPending(): void {
		if (pendingTimer !== undefined) {
			env.clearTimeout(pendingTimer);
			pendingTimer = undefined;
		}
	}

	function engageBackoff(): void {
		requestInFlight = false;
		ownLock = false;
		blockedUntil = env.now() + backoffMs;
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
		try {
			result = useOptions
				? env.requestPointerLock({ unadjustedMovement: true })
				: env.requestPointerLock();
		} catch (error: unknown) {
			if (token !== requestToken) return;
			if (useOptions && isNotSupportedError(error)) {
				runRequest(token, false);
				return;
			}
			engageBackoff();
			return;
		}

		if (!isPromiseLike(result)) return;

		void result.then(
			() => {
				if (token !== requestToken) return;
				requestInFlight = false;
				ownLock = isOwnElementLocked();
			},
			(error: unknown) => {
				if (token !== requestToken) return;
				if (useOptions && isNotSupportedError(error)) {
					runRequest(token, false);
					return;
				}
				engageBackoff();
			},
		);
	}

	function attemptLock(): void {
		pendingTimer = undefined;
		if (!canAttemptNow()) return;
		requestInFlight = true;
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
		if (locked) {
			cancelPending();
			if (requestInFlight && isOwnElementLocked()) {
				ownLock = true;
				requestInFlight = false;
			}
		} else {
			requestToken += 1;
			ownLock = false;
			requestInFlight = false;
		}
		return locked;
	}

	function handlePointerLockError(): void {
		cancelPending();
		requestToken += 1;
		engageBackoff();
	}

	function exitOwnLock(): void {
		cancelPending();
		if (!ownLock || env.getPointerLockElement() === null) return;
		try {
			env.exitPointerLock();
		} catch {
			/* ignore */
		}
	}

	return {
		scheduleDeferredLock,
		cancelPending,
		handlePointerLockChange,
		handlePointerLockError,
		exitOwnLock,
		ownsLock: () => ownLock,
		isLocked: () => env.getPointerLockElement() !== null,
	};
}
