// Labels for input ids. Single source of truth — fixes the legacy drift where
// inject.js lacked Mouse3/Mouse4 that options.js had (REBUILD.md bug item 2).
//
// Named inputs resolve through i18n; layout-dependent printable codes consult an
// optional KeyboardLayoutMap first, then fall back to US-QWERTY keycap names.

import { actionEq } from './controller-actions';
import { baseLocale, t, type Locale, type MessageKey } from './i18n';
import type { Action, Bindings } from './types';

/** Message key for each named input id; absent ids fall back to derivation. */
const NAMED: Record<string, MessageKey> = {
	Mouse0: 'input_mouse_left',
	Mouse1: 'input_mouse_middle',
	Mouse2: 'input_mouse_right',
	Mouse3: 'input_mouse4',
	Mouse4: 'input_mouse5',
	WheelUp: 'input_wheel_up',
	WheelDown: 'input_wheel_down',
	ArrowUp: 'input_arrow_up',
	ArrowDown: 'input_arrow_down',
	ArrowLeft: 'input_arrow_left',
	ArrowRight: 'input_arrow_right',
	ControlLeft: 'input_ctrl_left',
	ControlRight: 'input_ctrl_right',
	ShiftLeft: 'input_shift_left',
	ShiftRight: 'input_shift_right',
	AltLeft: 'input_alt_left',
	AltRight: 'input_alt_right',
	MetaLeft: 'input_meta_left',
	MetaRight: 'input_meta_right',
	Backquote: 'input_backquote',
};

const PUNCTUATION_LABELS: Record<string, string> = {
	Minus: '-',
	Equal: '=',
	BracketLeft: '[',
	BracketRight: ']',
	Backslash: '\\',
	IntlBackslash: '\\',
	Semicolon: ';',
	Quote: "'",
	Comma: ',',
	Period: '.',
	Slash: '/',
};

const STATIC_LABELS: Record<string, string> = {
	Numpad0: 'Num 0',
	Numpad1: 'Num 1',
	Numpad2: 'Num 2',
	Numpad3: 'Num 3',
	Numpad4: 'Num 4',
	Numpad5: 'Num 5',
	Numpad6: 'Num 6',
	Numpad7: 'Num 7',
	Numpad8: 'Num 8',
	Numpad9: 'Num 9',
	NumpadAdd: 'Num +',
	NumpadSubtract: 'Num -',
	NumpadMultiply: 'Num *',
	NumpadDivide: 'Num /',
	NumpadDecimal: 'Num .',
	NumpadEnter: 'Num Enter',
	NumpadEqual: 'Num =',
	CapsLock: 'Caps Lock',
	PageUp: 'PgUp',
	PageDown: 'PgDn',
	Delete: 'Del',
	Insert: 'Ins',
};

function isLayoutMappableCode(id: string): boolean {
	return (
		id.startsWith('Key') ||
		id.startsWith('Digit') ||
		id === 'Backquote' ||
		Object.hasOwn(PUNCTUATION_LABELS, id)
	);
}

function formatLayoutChar(id: string, mapped: string, locale: Locale): string | null {
	const trimmed = mapped.trim();
	if (!trimmed) return null;
	if (id === 'Backquote' && trimmed === '`') return t('input_backquote', locale);
	if (trimmed === 'ß') return 'ß';
	return trimmed.length === 1 ? trimmed.toUpperCase() : trimmed;
}

/** Human-readable label for an input id, in the given locale (default base). */
export function prettyInput(
	id: string,
	locale: Locale = baseLocale,
	layoutMap?: ReadonlyMap<string, string>,
): string {
	if (layoutMap && isLayoutMappableCode(id)) {
		const mapped = layoutMap.get(id);
		if (mapped) {
			const formatted = formatLayoutChar(id, mapped, locale);
			if (formatted) return formatted;
		}
	}
	if (Object.hasOwn(NAMED, id)) return t(NAMED[id]!, locale);
	if (Object.hasOwn(PUNCTUATION_LABELS, id)) return PUNCTUATION_LABELS[id]!;
	if (Object.hasOwn(STATIC_LABELS, id)) return STATIC_LABELS[id]!;
	if (id.startsWith('Key')) return id.slice(3);
	if (id.startsWith('Digit')) return id.slice(5);
	return id;
}

const LEFT_STICK_DIRECTIONS: readonly Action[] = [
	{ t: 'a', a: 1, v: -1 }, // Up
	{ t: 'a', a: 0, v: -1 }, // Left
	{ t: 'a', a: 1, v: 1 }, // Down
	{ t: 'a', a: 0, v: 1 }, // Right
];

/**
 * Format the currently bound Left Stick keys (Up, Left, Down, Right) using
 * layout-aware labels. Returns compact `"WASD"` / `"ZQSD"` for 4 single-char
 * keys, `"Up Arrow / Left Arrow / ..."` otherwise, or `null` when all 4 are unbound.
 */
export function formatLeftStickLabel(
	bindings: Bindings,
	locale: Locale = baseLocale,
	layoutMap?: ReadonlyMap<string, string>,
): string | null {
	const slots = LEFT_STICK_DIRECTIONS.map((action) =>
		Object.keys(bindings)
			.filter((id) => actionEq(bindings[id], action))
			.map((id) => prettyInput(id, locale, layoutMap)),
	);
	if (slots.every((labels) => labels.length === 0)) return null;
	if (slots.every((labels) => labels.length === 1 && labels[0]!.length === 1)) {
		return slots.map((labels) => labels[0]!).join('');
	}
	return slots.map((labels) => (labels.length > 0 ? labels.join('/') : '–')).join(' / ');
}

/** Prettify a hyphen-slug into a Title-Case label ("forza-horizon-5" -> "Forza Horizon 5"). */
export function prettifySlug(slug: string): string {
	let decoded = slug;
	try {
		decoded = decodeURIComponent(slug);
	} catch {
		/* keep raw slug */
	}
	return decoded
		.split('-')
		.filter((w) => w.length > 0)
		.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
		.join(' ');
}
