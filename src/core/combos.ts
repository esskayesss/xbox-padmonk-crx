// Keyboard combo helpers, ported from the legacy options.js / inject.js.

import { baseLocale, m, type Locale } from './i18n';
import { prettyInput } from './labels';
import type { Combo } from './types';

/**
 * Build a combo from a keydown event. A modifier flag is set only when that
 * modifier is held *and* the pressed key is not the modifier itself — so
 * pressing Shift alone yields a plain `ShiftLeft` combo, not shift+ShiftLeft.
 */
export function comboFromEvent(e: KeyboardEvent): Combo {
	return {
		code: e.code,
		ctrl: e.ctrlKey && e.code !== 'ControlLeft' && e.code !== 'ControlRight',
		alt: e.altKey && e.code !== 'AltLeft' && e.code !== 'AltRight',
		shift: e.shiftKey && e.code !== 'ShiftLeft' && e.code !== 'ShiftRight',
		meta: e.metaKey && e.code !== 'MetaLeft' && e.code !== 'MetaRight',
	};
}

/** Render a combo as "Ctrl+Alt+Shift+Meta+Key" in that fixed order. */
export function comboLabel(
	combo: Combo,
	locale: Locale = baseLocale,
	layoutMap?: ReadonlyMap<string, string>,
): string {
	const parts: string[] = [];
	if (combo.ctrl) parts.push(m.combo_ctrl({}, { locale }));
	if (combo.alt) parts.push(m.combo_alt({}, { locale }));
	if (combo.shift) parts.push(m.combo_shift({}, { locale }));
	if (combo.meta) parts.push(m.combo_meta({}, { locale }));
	parts.push(prettyInput(combo.code, locale, layoutMap));
	return parts.join('+');
}

const MODIFIER_CODES = new Set([
	'ControlLeft',
	'ControlRight',
	'AltLeft',
	'AltRight',
	'ShiftLeft',
	'ShiftRight',
	'MetaLeft',
	'MetaRight',
]);

/** True when `code` is a standalone modifier key (`Control`, `Alt`, `Shift`, `Meta`). */
export function isModifierCode(code: string): boolean {
	return MODIFIER_CODES.has(code);
}

function isSelfModifier(code: string, mod: 'ctrl' | 'alt' | 'shift' | 'meta'): boolean {
	switch (mod) {
		case 'ctrl':
			return code === 'ControlLeft' || code === 'ControlRight';
		case 'alt':
			return code === 'AltLeft' || code === 'AltRight';
		case 'shift':
			return code === 'ShiftLeft' || code === 'ShiftRight';
		case 'meta':
			return code === 'MetaLeft' || code === 'MetaRight';
	}
}

/** True when a keyboard event exactly matches a combo (code + non-self modifiers). */
export function comboMatches(combo: Combo, e: KeyboardEvent): boolean {
	if (e.code !== combo.code) return false;
	// Mirror comboFromEvent: ignore the modifier flag corresponding to e.code
	// itself so bare modifier hotkeys (e.g. ShiftLeft) match when pressed.
	const ctrl = Boolean(e.ctrlKey) && !isSelfModifier(e.code, 'ctrl');
	const alt = Boolean(e.altKey) && !isSelfModifier(e.code, 'alt');
	const shift = Boolean(e.shiftKey) && !isSelfModifier(e.code, 'shift');
	const meta = Boolean(e.metaKey) && !isSelfModifier(e.code, 'meta');
	return (
		ctrl === Boolean(combo.ctrl) &&
		alt === Boolean(combo.alt) &&
		shift === Boolean(combo.shift) &&
		meta === Boolean(combo.meta)
	);
}
