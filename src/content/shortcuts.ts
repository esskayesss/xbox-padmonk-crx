// Trusted global shortcuts (ISOLATED world): toggle combo, help combo, and
// Escape-to-close for the binds overlay.
//
// Page scripts share the DOM but not this world, and synthetic events have
// `isTrusted === false`, so a page can never forge F8, open the overlay, or
// trigger durable toggles. Matching keys are swallowed (including their keyup
// and auto-repeat) so neither the page nor the MAIN driver sees them.

import { comboMatches } from '../core/combos';
import { isBareEscapeCombo } from '../core/fields';
import type { Combo } from '../core/types';

export interface ShortcutHandlers {
	/** Current combos, or null before the first resolved config (shortcuts inert). */
	combos(): { toggleCombo: Combo; helpCombo: Combo; unlockCombo?: Combo } | null;
	onToggle(): void;
	/** Help combo; return false when this frame has no overlay (event passes through). */
	onHelp(): boolean;
	/** Non-Escape unlock combo while pointer-locked; return true when consumed. */
	onUnlock?(): boolean;
	/** Escape: close the overlay if open; return true when consumed. */
	onEscape(): boolean;
}

export interface ShortcutTarget {
	addEventListener(type: string, listener: (event: Event) => void, capture: boolean): void;
	removeEventListener(type: string, listener: (event: Event) => void, capture: boolean): void;
}

function swallow(event: Event): void {
	event.preventDefault();
	event.stopImmediatePropagation();
}

/** Install capture-phase shortcut listeners; returns an uninstall function. */
export function installShortcuts(
	handlers: ShortcutHandlers,
	target: ShortcutTarget = window,
): () => void {
	const swallowedCodes = new Set<string>();

	const onKeyDown = (raw: Event): void => {
		const event = raw as KeyboardEvent;
		if (!event.isTrusted) return;
		if (swallowedCodes.has(event.code)) {
			if (event.repeat) {
				// Auto-repeat of a consumed shortcut stays invisible to page + MAIN.
				swallow(event);
				return;
			}
			// A fresh press means the keyup was never delivered (macOS drops the
			// keyup of a Meta chord's key): forget the stale entry, never trap it.
			swallowedCodes.delete(event.code);
		}
		if (event.repeat) return;
		const combos = handlers.combos();
		let handled = false;
		if (combos && comboMatches(combos.helpCombo, event)) {
			handled = handlers.onHelp();
		} else if (combos && comboMatches(combos.toggleCombo, event)) {
			handlers.onToggle();
			handled = true;
		} else if (
			combos?.unlockCombo &&
			!isBareEscapeCombo(combos.unlockCombo) &&
			comboMatches(combos.unlockCombo, event)
		) {
			handled = handlers.onUnlock?.() ?? false;
		} else if (event.code === 'Escape') {
			handled = handlers.onEscape();
		}
		if (!handled) return;
		swallowedCodes.add(event.code);
		swallow(event);
	};

	const onKeyUp = (raw: Event): void => {
		const event = raw as KeyboardEvent;
		if (!event.isTrusted || !swallowedCodes.delete(event.code)) return;
		swallow(event);
	};

	const reset = (): void => swallowedCodes.clear();

	target.addEventListener('keydown', onKeyDown, true);
	target.addEventListener('keyup', onKeyUp, true);
	target.addEventListener('blur', reset, false);
	return () => {
		target.removeEventListener('keydown', onKeyDown, true);
		target.removeEventListener('keyup', onKeyUp, true);
		target.removeEventListener('blur', reset, false);
		swallowedCodes.clear();
	};
}

/**
 * Escape while the overlay is open: the first press closes a nested popup
 * (profile dropdown) if one is open, otherwise the overlay. Always consumed
 * while open so it never leaks to the game.
 */
export function handleOverlayEscape(
	overlayOpen: boolean,
	dismissNested: () => boolean,
	closeOverlay: () => void,
): boolean {
	if (!overlayOpen) return false;
	if (!dismissNested()) closeOverlay();
	return true;
}
