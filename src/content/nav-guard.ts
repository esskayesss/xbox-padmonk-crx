// padmonk nav-guard — neutralize mouse back/forward (buttons 3/4) navigation.
//
// WHY THIS EXISTS (and why preventDefault can't do it):
//   - Chrome does NOT forward back/forward mouse button presses (X1/X2, button
//     3/4) to the content layer as a cancelable default action
//     (w3c/pointerevents#191). mousedown/mouseup/auxclick preventDefault all
//     fail to stop the navigation.
//   - Browser history TRAVERSALS are explicitly non-cancelable, even
//     same-document (WICG/navigation-api#32), so the Navigation API can't cancel
//     them either.
//   - The only reliable cross-platform JS lever is a history SENTINEL: push a
//     tagged dummy entry on top of the stack so a back press pops the sentinel
//     instead of leaving the page, then immediately re-push it (re-trap).
//
// ANTI-CORRUPTION: we only ever act on OUR OWN sentinel entry and only
// re-push / pop while it is the top of the stack — xCloud's own history
// entries and popstates pass through untouched. The coordinator arms us only
// during pointer-locked gameplay with a nav button bound (tight window), which
// keeps us clear of xCloud's lobby->launch routing.

/** Tag key stamped onto our sentinel history entry. */
export const NAV_SENTINEL_KEY = '__padmonkNav';

/** True when a history state object is one of OUR sentinel entries. */
export function isNavSentinel(state: unknown): boolean {
	return Boolean(
		state && typeof state === 'object' && (state as Record<string, unknown>)[NAV_SENTINEL_KEY],
	);
}

/** Mouse back/forward buttons that the browser treats as history navigation. */
export const NAV_BUTTON_IDS = ['Mouse3', 'Mouse4'] as const;
export type NavButtonId = (typeof NAV_BUTTON_IDS)[number];

/**
 * True when a nav mouse button is a controller bind OR mouse→LStick activation.
 * Activation-only Mouse3/4 still need the history sentinel so Hold/Toggle can
 * fire without browser back/forward (raw mousedown is unreliable for these).
 */
export function isNavMouseInputActive(
	id: NavButtonId,
	bindings: Record<string, unknown>,
	activationInput: string | null | undefined,
): boolean {
	return Boolean(bindings[id]) || activationInput === id;
}

/** True when any Mouse3/Mouse4 is controller-bound or activation. */
export function hasNavMouseInput(
	bindings: Record<string, unknown>,
	activationInput: string | null | undefined,
): boolean {
	return NAV_BUTTON_IDS.some((id) => isNavMouseInputActive(id, bindings, activationInput));
}

/**
 * Pure arming predicate (unit-testable). Arm only while the pad is live, a nav
 * button is bound (controller and/or activation), and the pointer is locked
 * (active gameplay) — outside that window the page must navigate normally.
 */
export function shouldArmNavGuard(input: {
	enabled: boolean;
	navButtonBound: boolean;
	pointerLocked: boolean;
}): boolean {
	return input.enabled && input.navButtonBound && input.pointerLocked;
}

/** Which way a history traversal popped our sentinel, when the browser can tell. */
export type NavDirection = 'back' | 'forward' | 'unknown';

export interface NavGuardOptions {
	/**
	 * Pulse the bound nav input(s) when our sentinel is popped. The raw
	 * mousedown for buttons 3/4 is not reliably delivered (see file header), so
	 * the popstate pop is our authoritative "nav button pressed" signal.
	 */
	onNavInput: (direction: NavDirection) => void;
}

/** Minimal history/event surface — injected so the guard is testable headless. */
export interface NavGuardEnv {
	getState(): unknown;
	pushSentinel(state: unknown): void;
	addPopstateListener(fn: () => void): void;
	removePopstateListener(fn: () => void): void;
	/** Current session-history index (Navigation API), or null when unavailable. */
	getIndex?(): number | null;
}

function realEnv(): NavGuardEnv {
	return {
		getState: () => history.state,
		pushSentinel: (s) => history.pushState(s, '', location.href),
		addPopstateListener: (fn) => window.addEventListener('popstate', fn, true),
		removePopstateListener: (fn) => window.removeEventListener('popstate', fn, true),
		getIndex: () => {
			const nav = (globalThis as { navigation?: { currentEntry?: { index?: number } } }).navigation;
			const index = nav?.currentEntry?.index;
			return typeof index === 'number' && index >= 0 ? index : null;
		},
	};
}

/**
 * Map a traversal direction onto the nav mouse button to pulse. Back is
 * Mouse3, forward is Mouse4; an unknown direction prefers Mouse3 (the only
 * button that can pop a top-of-stack sentinel) unless only Mouse4 is active.
 */
export function navButtonForDirection(
	direction: NavDirection,
	isActive: (id: NavButtonId) => boolean,
): NavButtonId | null {
	if (direction === 'back') return isActive('Mouse3') ? 'Mouse3' : null;
	if (direction === 'forward') return isActive('Mouse4') ? 'Mouse4' : null;
	if (isActive('Mouse3')) return 'Mouse3';
	return isActive('Mouse4') ? 'Mouse4' : null;
}

export interface NavGuard {
	arm(): void;
	disarm(): void;
	uninstall(): void;
}

/**
 * Install the guard. Returns arm()/disarm()/uninstall(); the coordinator decides
 * WHEN to arm via shouldArmNavGuard. Idempotent: double arm()/disarm() is safe.
 */
export function installNavGuard(opts: NavGuardOptions, env: NavGuardEnv = realEnv()): NavGuard {
	let armed = false;
	let sentinelIndex: number | null = null;

	const sentinel = (): Record<string, unknown> => ({ [NAV_SENTINEL_KEY]: true, ts: Date.now() });

	function onPop(): void {
		if (!armed) return;
		// Still sitting on our own sentinel (a forward press returned to it, or a
		// foreign entry stacked above it was popped) — stay trapped, do nothing.
		if (isNavSentinel(env.getState())) return;
		// Our sentinel was popped by a back/forward press: note the direction,
		// re-trap so the page never actually leaves, then signal the input.
		const index = env.getIndex?.() ?? null;
		const direction: NavDirection =
			index === null || sentinelIndex === null
				? 'unknown'
				: index < sentinelIndex
					? 'back'
					: index > sentinelIndex
						? 'forward'
						: 'unknown';
		try {
			env.pushSentinel(sentinel());
		} catch {
			/* history refused (sandboxed frame) */
		}
		sentinelIndex = env.getIndex?.() ?? null;
		opts.onNavInput(direction);
	}

	function arm(): void {
		if (armed) return;
		armed = true;
		// Reuse an existing top-of-stack sentinel across unlock/re-lock cycles so
		// history never bloats and disarm never needs to call history.back().
		if (!isNavSentinel(env.getState())) {
			try {
				env.pushSentinel(sentinel());
			} catch {
				/* history refused */
			}
		}
		sentinelIndex = env.getIndex?.() ?? null;
		env.addPopstateListener(onPop);
	}

	function disarm(): void {
		if (!armed) return;
		armed = false;
		env.removePopstateListener(onPop);
		// Intentionally do NOT call history.back() here: popping asynchronously on
		// Escape / pointer-lock loss triggers SPA popstate / React Router blockers
		// (issue #12: "Switch game / Never mind" + reload).
	}

	function uninstall(): void {
		disarm();
	}

	return { arm, disarm, uninstall };
}
