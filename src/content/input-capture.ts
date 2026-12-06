// padmonk input-capture — MAIN-world DOM event wiring.
//
// All gameplay keyboard / mouse / wheel / pointer-lock / focus-loss listeners
// live here. The driver (inject.ts) owns state + config and passes a typed
// `CaptureController` so this module stays pure DOM plumbing. Toggle/help
// shortcuts are NOT handled here: they belong to the trusted ISOLATED bridge.
//
// Capture-phase on window/document: we attach in CAPTURE phase so we intercept
// mapped gameplay keys before page handlers while yielding cleanly to Xbox
// dialogs, editable fields, interactive controls, first-click pointer lock, and
// site-owned pointer lock (native mouse & keyboard mode).

import { comboMatches } from '../core/combos';
import { DEFAULT_UNLOCK_COMBO } from '../core/fields';
import type { Combo, Config } from '../core/types';

/**
 * Toggle/help shortcuts belong to the trusted ISOLATED bridge. This world may
 * register its capture listener first, so a shortcut whose base key is also a
 * gameplay bind (e.g. Alt+KeyF with KeyF bound) must pass through untouched.
 */
export function isGlobalShortcut(config: Config, e: KeyboardEvent): boolean {
	return comboMatches(config.toggleCombo, e) || comboMatches(config.helpCombo, e);
}
/** Accept a pointer-locked mousemove delta if both components are finite. */
export function acceptMouseDelta(dx: number, dy: number): boolean {
	return Number.isFinite(dx) && Number.isFinite(dy);
}

/** Hardware-originated events only. Synthetic page events must not mutate pad state. */
export function isTrustedHardwareEvent(event: Pick<Event, 'isTrusted'>): boolean {
	return event.isTrusted;
}

/** Ignore duplicate delivery of same DOM event across capture targets. */
export function createEventDeduper(): (event: Event) => boolean {
	const handled = new WeakSet<Event>();
	return (event: Event): boolean => {
		if (handled.has(event)) return false;
		handled.add(event);
		return true;
	};
}

/** Shared trust + dedupe gate used by every hardware input handler. */
export interface InputEventCoordinator {
	handle<T extends Event>(event: T, handler: (event: T) => void): boolean;
}

export function createInputEventCoordinator(): InputEventCoordinator {
	const claimEvent = createEventDeduper();
	return {
		handle<T extends Event>(event: T, handler: (event: T) => void): boolean {
			if (!isTrustedHardwareEvent(event) || !claimEvent(event)) return false;
			handler(event);
			return true;
		},
	};
}

export interface CaptureController {
	/** Current live config (re-read each event — config swaps via the bridge). */
	getConfig(): Config;
	/** True when an input id has a binding (drives swallow + apply decisions). */
	isBound(id: string): boolean;
	/** Apply input edge; releases clear held state even after disable/remapping. */
	apply(id: string, down: boolean): void;
	/**
	 * True while the SITE (not padmonk) holds pointer lock: the game is in native
	 * mouse & keyboard mode, so gameplay input passes through untouched.
	 */
	isYieldingToSite(): boolean;
	/** True when an event originated inside our HUD/overlay shadow hosts. */
	isUiEvent(e: Event): boolean;
	/** True when keyboard input is aimed at an editable input/textarea/contentEditable. */
	isEditableTarget(e: Event): boolean;
	/** True when the page has a visible non-Padmonk modal/dialog blocking gameplay. */
	hasBlockingDialog(): boolean;
	/** True when an unlocked mouse press targets an interactive page UI control. */
	isInteractiveClickTarget(e: Event): boolean;
	/** Schedule deferred pointer lock after page pointerup/click handlers finish. */
	schedulePointerLock(): void;
	/** Cancel any pending deferred pointer lock request. */
	cancelPendingPointerLock(): void;
	/** Notify coordinator on document pointerlockerror. */
	onPointerLockError(): void;
	/** Accumulate raw mouse movement into the pad's pending right-stick delta. */
	addMouseDelta(dx: number, dy: number): void;
	/** Drop all held inputs + pending mouse delta (focus/visibility loss, toggle-off). */
	clearInputs(): void;
	/** Notify the coordinator when pointer-lock engages/releases (nav-guard arming). */
	onPointerLockChange(locked: boolean): void;
	/** Shortcut combo that releases pointer lock (defaults to bare Escape). */
	getUnlockCombo?(): Combo;
	/** Unlock combo pressed while pointer-locked: return 'released', 'defer-keyup', or false. */
	onEscapeWhileLocked?(): 'released' | 'defer-keyup' | false;
	/** Called on matching unlock keyup when onEscapeWhileLocked returned 'defer-keyup'. */
	onEscapeKeyUp?(): void;
}

function swallow(e: Event): void {
	e.preventDefault();
	e.stopPropagation();
	if (e.stopImmediatePropagation) e.stopImmediatePropagation();
}

const WHEEL_PRESS_MS = 40;
const WHEEL_GAP_MS = 30;
const WHEEL_MAX_QUEUED = 2;

type WheelId = 'WheelUp' | 'WheelDown';
interface WheelPulseState {
	phase: 'idle' | 'pressed' | 'gap';
	timer: ReturnType<typeof setTimeout> | undefined;
	queued: number;
}

/**
 * Attach every page listener and return a teardown fn that removes them all.
 */
export function installInputCapture(ctrl: CaptureController): () => void {
	let pointerLocked = document.pointerLockElement != null;
	ctrl.onPointerLockChange(pointerLocked);

	const eventCoordinator = createInputEventCoordinator();
	/** Codes whose keydown was a global shortcut: their keyup is not ours either. */
	const shortcutCodes = new Set<string>();
	let swallowUnlockCode: string | null = null;
	let pendingUnlockRelease = false;
	const passedThroughButtons = new Set<number>();
	let pendingLockButton: number | null = null;
	const wheelPulses: Record<WheelId, WheelPulseState> = {
		WheelUp: { phase: 'idle', timer: undefined, queued: 0 },
		WheelDown: { phase: 'idle', timer: undefined, queued: 0 },
	};

	function clearWheelPulses(): void {
		for (const id of ['WheelUp', 'WheelDown'] as const) {
			const state = wheelPulses[id];
			if (state.timer !== undefined) clearTimeout(state.timer);
			state.timer = undefined;
			state.phase = 'idle';
			state.queued = 0;
		}
	}

	function startWheelPulse(id: WheelId): void {
		const state = wheelPulses[id];
		state.phase = 'pressed';
		ctrl.apply(id, true);
		state.timer = setTimeout(() => {
			state.timer = undefined;
			ctrl.apply(id, false);
			if (state.queued > 0 && ctrl.getConfig().enabled && ctrl.isBound(id)) {
				state.phase = 'gap';
				state.timer = setTimeout(() => {
					state.timer = undefined;
					if (!ctrl.getConfig().enabled || !ctrl.isBound(id)) {
						state.phase = 'idle';
						state.queued = 0;
						return;
					}
					state.queued -= 1;
					startWheelPulse(id);
				}, WHEEL_GAP_MS);
			} else {
				state.phase = 'idle';
				state.queued = 0;
			}
		}, WHEEL_PRESS_MS);
	}

	function triggerWheelNotch(id: WheelId): void {
		const state = wheelPulses[id];
		if (state.phase === 'idle') {
			startWheelPulse(id);
		} else {
			state.queued = Math.min(state.queued + 1, WHEEL_MAX_QUEUED);
		}
	}

	// --- Keyboard --------------------------------------------------------------
	function onKey(e: KeyboardEvent, down: boolean): void {
		const config = ctrl.getConfig();
		if (down && isGlobalShortcut(config, e)) {
			shortcutCodes.add(e.code);
			return;
		}
		if (!down && shortcutCodes.delete(e.code)) {
			ctrl.apply(e.code, false);
			return;
		}
		if (!down && swallowUnlockCode !== null && e.code === swallowUnlockCode) {
			swallowUnlockCode = null;
			const shouldRelease = pendingUnlockRelease;
			pendingUnlockRelease = false;
			ctrl.apply(e.code, false);
			swallow(e);
			if (shouldRelease) ctrl.onEscapeKeyUp?.();
			return;
		}
		if (ctrl.isUiEvent(e)) {
			if (!down) ctrl.apply(e.code, false);
			return;
		}
		if (down && !e.repeat && pointerLocked) {
			const unlockCombo = ctrl.getUnlockCombo?.() ?? DEFAULT_UNLOCK_COMBO;
			if (comboMatches(unlockCombo, e)) {
				const handled = ctrl.onEscapeWhileLocked?.();
				if (handled) {
					swallowUnlockCode = e.code;
					pendingUnlockRelease = handled === 'defer-keyup';
					swallow(e);
					return;
				}
			}
		}

		// A release can arrive after config disabled or remapped its id. It must still
		// drop held state, but disabled/unbound releases should not swallow page input.
		if (!down) ctrl.apply(e.code, false);
		if (!config.enabled || ctrl.isYieldingToSite()) return;

		const mapped = ctrl.isBound(e.code);
		if (!mapped) return;

		// While unlocked, never hijack typing into page inputs or open site dialogs.
		if (!pointerLocked && (ctrl.isEditableTarget(e) || ctrl.hasBlockingDialog())) {
			return;
		}

		swallow(e);
		if (down && !e.repeat) ctrl.apply(e.code, true);
	}

	const keydownHandler = (e: Event) => {
		eventCoordinator.handle(e, (event) => onKey(event as KeyboardEvent, true));
	};
	const keyupHandler = (e: Event) => {
		eventCoordinator.handle(e, (event) => onKey(event as KeyboardEvent, false));
	};
	window.addEventListener('keydown', keydownHandler, true);
	window.addEventListener('keyup', keyupHandler, true);

	// --- Mouse buttons ---------------------------------------------------------
	function onMouseButton(e: MouseEvent, down: boolean): void {
		const id = 'Mouse' + e.button;
		// CLICK-SAFETY: UI presses never bind or pointer-lock, but a release that
		// lands over UI must still clear a page-originated held mouse button.
		if (ctrl.isUiEvent(e)) {
			if (!down) {
				ctrl.apply(id, false);
				passedThroughButtons.delete(e.button);
				if (pendingLockButton === e.button) pendingLockButton = null;
			}
			return;
		}

		// Release must clear stale held state even if config became disabled/unbound.
		if (!down) ctrl.apply(id, false);

		const config = ctrl.getConfig();
		// If the matching mousedown passed through to the page (e.g. first-click
		// unlock or dialog click), let its mouseup pass through too even if the site
		// acquired pointer lock in between.
		if (!down && passedThroughButtons.delete(e.button)) {
			if (pendingLockButton === e.button) {
				pendingLockButton = null;
				if (
					config.enabled &&
					!pointerLocked &&
					!ctrl.hasBlockingDialog() &&
					!ctrl.isInteractiveClickTarget(e)
				) {
					ctrl.schedulePointerLock();
				}
			}
			return;
		}

		if (!config.enabled || ctrl.isYieldingToSite()) {
			pendingLockButton = null;
			return;
		}
		const mapped = ctrl.isBound(id);

		if (!pointerLocked) {
			if (down) {
				if (ctrl.hasBlockingDialog() || ctrl.isInteractiveClickTarget(e)) {
					pendingLockButton = null;
					passedThroughButtons.add(e.button);
					return;
				}
				if (config.lockPointerOnClick) {
					pendingLockButton = e.button;
				}
				// Always let unlocked Mouse0 clicks reach the page intact so xCloud
				// handles its own gesture gate / pointer lock even when lockPointerOnClick is off.
				if (e.button === 0) {
					passedThroughButtons.add(e.button);
					return;
				}
				if (mapped) {
					ctrl.apply(id, true);
					swallow(e);
				} else {
					passedThroughButtons.add(e.button);
				}
				return;
			}

			if (pendingLockButton === e.button) {
				pendingLockButton = null;
				if (!ctrl.hasBlockingDialog() && !ctrl.isInteractiveClickTarget(e)) {
					ctrl.schedulePointerLock();
				}
			}
			if (mapped) swallow(e);
			return;
		}

		pendingLockButton = null;
		if (mapped) {
			if (down) ctrl.apply(id, true);
			swallow(e);
		}
	}

	const mousedownHandler = (e: Event) => {
		eventCoordinator.handle(e, (event) => onMouseButton(event as MouseEvent, true));
	};
	const mouseupHandler = (e: Event) => {
		eventCoordinator.handle(e, (event) => onMouseButton(event as MouseEvent, false));
	};
	window.addEventListener('mousedown', mousedownHandler, true);
	window.addEventListener('mouseup', mouseupHandler, true);

	// --- Mouse move (right stick; only while padmonk owns the pointer lock) ----
	const mousemoveHandler = (e: Event): void => {
		eventCoordinator.handle(e, (event) => {
			const me = event as MouseEvent;
			const config = ctrl.getConfig();
			if (!config.enabled) return;
			// Only steer when the pointer is locked; otherwise the OS cursor is in charge.
			// A site-owned lock means native MNK aims: never double-aim through the pad.
			if (!pointerLocked || ctrl.isYieldingToSite()) return;
			const dx = me.movementX || 0;
			const dy = me.movementY || 0;
			if (!acceptMouseDelta(dx, dy)) return;
			ctrl.addMouseDelta(dx, dy);
		});
	};
	window.addEventListener('mousemove', mousemoveHandler, true);

	// --- Wheel (pulse a bound wheel direction) ---------------------------------
	const wheelHandler = (e: Event): void => {
		eventCoordinator.handle(e, (event) => {
			if (ctrl.isUiEvent(event)) return;
			const config = ctrl.getConfig();
			if (!config.enabled || ctrl.isYieldingToSite()) return;
			const we = event as WheelEvent;
			if (we.deltaY === 0) return;
			const id: WheelId = we.deltaY < 0 ? 'WheelUp' : 'WheelDown';
			if (!ctrl.isBound(id)) return;
			if (!pointerLocked && (ctrl.hasBlockingDialog() || ctrl.isEditableTarget(event))) return;
			triggerWheelNotch(id);
			swallow(event);
		});
	};
	window.addEventListener('wheel', wheelHandler, { capture: true, passive: false });

	// --- Context menu (suppress only when actively aiming) ---------------------
	const contextmenuHandler = (e: Event): void => {
		eventCoordinator.handle(e, (event) => {
			const config = ctrl.getConfig();
			if (config.enabled && pointerLocked && !ctrl.isYieldingToSite()) event.preventDefault();
		});
	};
	window.addEventListener('contextmenu', contextmenuHandler, true);

	// --- Pointer-lock change / error -------------------------------------------
	const pointerlockchangeHandler = (): void => {
		pointerLocked = document.pointerLockElement != null;
		if (pointerLocked) pendingLockButton = null;
		ctrl.onPointerLockChange(pointerLocked);
	};
	const pointerlockerrorHandler = (): void => {
		pendingLockButton = null;
		ctrl.onPointerLockError();
	};
	document.addEventListener('pointerlockchange', pointerlockchangeHandler, true);
	document.addEventListener('pointerlockerror', pointerlockerrorHandler, true);

	// --- Focus / visibility loss: clear stuck inputs ---------------------------
	// If a keyup/mouseup fires outside the page (Alt-Tab while holding W) it never
	// reaches us, so the input would stick. Drop everything on focus/visibility loss.
	function resetOnFocusLoss(): void {
		pendingLockButton = null;
		passedThroughButtons.clear();
		shortcutCodes.clear();
		swallowUnlockCode = null;
		pendingUnlockRelease = false;
		clearWheelPulses();
		ctrl.cancelPendingPointerLock();
		ctrl.clearInputs();
	}
	const blurHandler = (e: Event): void => {
		if (e.target != null && e.target !== window) return;
		resetOnFocusLoss();
	};
	const visibilityHandler = (): void => {
		if (document.visibilityState === 'hidden') resetOnFocusLoss();
	};
	window.addEventListener('blur', blurHandler, false);
	document.addEventListener('visibilitychange', visibilityHandler, true);

	// --- Teardown --------------------------------------------------------------
	return function uninstall(): void {
		clearWheelPulses();
		passedThroughButtons.clear();
		swallowUnlockCode = null;
		pendingUnlockRelease = false;
		window.removeEventListener('keydown', keydownHandler, true);
		window.removeEventListener('keyup', keyupHandler, true);
		window.removeEventListener('mousedown', mousedownHandler, true);
		window.removeEventListener('mouseup', mouseupHandler, true);
		window.removeEventListener('mousemove', mousemoveHandler, true);
		window.removeEventListener('wheel', wheelHandler, true);
		window.removeEventListener('contextmenu', contextmenuHandler, true);
		document.removeEventListener('pointerlockchange', pointerlockchangeHandler, true);
		document.removeEventListener('pointerlockerror', pointerlockerrorHandler, true);
		window.removeEventListener('blur', blurHandler, false);
		document.removeEventListener('visibilitychange', visibilityHandler, true);
	};
}
