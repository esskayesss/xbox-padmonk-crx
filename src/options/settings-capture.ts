// Window-level input capture for the Settings page: keyboard (including
// modifier-only combos committed on keyup), mouse buttons, wheel, and Escape
// cancel. The page owns what is being captured; this only routes raw input.
import { comboFromEvent, isModifierCode } from '../core/combos';
import type { Combo } from '../core/types';

export type CaptureMode = 'combo' | 'binding' | 'activation' | null;

export interface CaptureHandlers {
	/** Capture is live only while the page is visible and editable. */
	enabled(): boolean;
	mode(): CaptureMode;
	commitInput(inputId: string): void;
	commitCombo(combo: Combo): void;
	cancel(): void;
}

/** Fallback for a Mouse2 commit whose contextmenu event never arrives. */
export const CONTEXT_MENU_SUPPRESS_MS = 300;

function isControl(event: MouseEvent): boolean {
	const target = event.target as { closest?: (selector: string) => unknown } | null;
	return event.button === 0 && Boolean(target?.closest?.('button, .chip-x'));
}

/** Detaches every listener; `reset()` drops a held modifier (call on any capture change). */
export type CaptureListeners = (() => void) & { reset(): void };

export function attachCaptureListeners(target: EventTarget, h: CaptureHandlers): CaptureListeners {
	let pendingModifier: string | null = null;
	let lastMode: CaptureMode = null;
	// A Mouse2 commit ends capture before the browser fires `contextmenu`, so
	// the menu that belongs to that same click is suppressed through this flag.
	let suppressNextContextMenu = false;
	let suppressTimer: ReturnType<typeof setTimeout> | undefined;

	const clearSuppress = (): void => {
		suppressNextContextMenu = false;
		clearTimeout(suppressTimer);
		suppressTimer = undefined;
	};
	const armSuppress = (): void => {
		clearSuppress();
		suppressNextContextMenu = true;
		suppressTimer = setTimeout(clearSuppress, CONTEXT_MENU_SUPPRESS_MS);
	};
	/** Current mode; a held modifier never survives a capture-mode switch. */
	const currentMode = (): CaptureMode => {
		const mode = h.mode();
		if (mode !== lastMode) pendingModifier = null;
		lastMode = mode;
		return mode;
	};

	const onKey = (e: KeyboardEvent): void => {
		const mode = currentMode();
		if (!h.enabled() || mode === null) {
			pendingModifier = null;
			return;
		}
		e.preventDefault();
		e.stopPropagation();
		if (e.code === 'Escape') {
			pendingModifier = null;
			return h.cancel();
		}
		if (mode !== 'combo') return h.commitInput(e.code);
		if (!isModifierCode(e.code)) {
			pendingModifier = null;
			return h.commitCombo(comboFromEvent(e));
		}
		if (!e.repeat) pendingModifier = e.code;
	};
	const onKeyUp = (e: KeyboardEvent): void => {
		if (!h.enabled() || currentMode() !== 'combo' || e.code !== pendingModifier) return;
		e.preventDefault();
		e.stopPropagation();
		pendingModifier = null;
		h.commitCombo({ code: e.code, ctrl: false, alt: false, shift: false, meta: false });
	};
	const capturingInput = (): boolean => {
		const mode = currentMode();
		return h.enabled() && (mode === 'binding' || mode === 'activation');
	};
	const onMouse = (e: MouseEvent): void => {
		if (!capturingInput() || isControl(e)) return;
		e.preventDefault();
		if (e.button === 2) armSuppress();
		h.commitInput('Mouse' + e.button);
	};
	const onContextMenu = (e: MouseEvent): void => {
		if (suppressNextContextMenu) {
			clearSuppress();
			e.preventDefault();
			return;
		}
		if (capturingInput()) e.preventDefault();
	};
	// The window losing focus means the modifier keyup may never arrive here.
	// Element blurs reach this capture listener too; only the window's own counts.
	const onBlur = (e: Event): void => {
		if (e.target === target) pendingModifier = null;
	};
	const onWheel = (e: WheelEvent): void => {
		if (!capturingInput()) return;
		e.preventDefault();
		// Activation never accepts wheel; keep capture open without committing.
		if (h.mode() === 'binding') h.commitInput(e.deltaY < 0 ? 'WheelUp' : 'WheelDown');
	};

	const listeners: [string, (e: never) => void, AddEventListenerOptions][] = [
		['keydown', onKey, { capture: true }],
		['keyup', onKeyUp, { capture: true }],
		['mousedown', onMouse, { capture: true }],
		['contextmenu', onContextMenu, { capture: true }],
		['wheel', onWheel, { capture: true, passive: false }],
		['blur', onBlur, { capture: true }],
	];
	for (const [type, fn, options] of listeners) {
		target.addEventListener(type, fn as EventListener, options);
	}
	const detach = (): void => {
		clearSuppress();
		pendingModifier = null;
		for (const [type, fn, options] of listeners) {
			target.removeEventListener(type, fn as EventListener, options);
		}
	};
	return Object.assign(detach, {
		reset: (): void => {
			pendingModifier = null;
			lastMode = h.mode();
		},
	});
}
