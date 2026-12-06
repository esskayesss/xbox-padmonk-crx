// Atomic field normalizers: the single source of truth for cleaning untrusted
// bindings, combos, aim numerics, and mouse→left-stick activation. Config,
// Profile, and Globals normalizers all compose these primitives directly.

import { AIM_LIMITS, type AimSettingKey } from './aim-settings';
import { BUTTON_COUNT } from './constants';
import { isRecord, isSafeRecordKey } from './import-validation';
import { clamp } from './math';
import type { Action, Bindings, Combo } from './types';

export type MouseLStickMode = 'hold' | 'toggle';

export const DEFAULT_AIM: Readonly<Record<AimSettingKey, number>> = {
	sensitivity: 0.0144,
	verticalScale: 1,
	smoothing: 0.12,
	aimMin: 0.12,
	aimCurve: 0.75,
};

export const DEFAULT_TOGGLE_COMBO: Readonly<Combo> = {
	code: 'F8',
	ctrl: false,
	alt: false,
	shift: false,
	meta: false,
};

// Shift+F9 avoids xCloud's stream HUD ("Press F9 to view remaining playtime").
export const DEFAULT_HELP_COMBO: Readonly<Combo> = {
	code: 'F9',
	ctrl: false,
	alt: false,
	shift: true,
	meta: false,
};

export const DEFAULT_UNLOCK_COMBO: Readonly<Combo> = {
	code: 'ControlRight',
	ctrl: false,
	alt: false,
	shift: false,
	meta: false,
};

export const DEFAULT_UNLOCK_COMBO_FALLBACK: Readonly<Combo> = {
	code: 'F8',
	ctrl: false,
	alt: false,
	shift: true,
	meta: false,
};

export function bool(value: unknown, fallback: boolean): boolean {
	return typeof value === 'boolean' ? value : fallback;
}

/** Coerce to a finite number, falling back to a default, then clamp to range. */
export function num(value: unknown, fallback: number, lo: number, hi: number): number {
	const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
	return clamp(n, lo, hi);
}

/** Validate a single action shape; returns null if malformed. */
export function normalizeAction(raw: unknown): Action | null {
	if (!isRecord(raw)) return null;
	if (raw.t === 'b') {
		const i = raw.i;
		return typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < BUTTON_COUNT
			? { t: 'b', i }
			: null;
	}
	if (raw.t === 'a') {
		const { a, v } = raw;
		return (a === 0 || a === 1) && (v === -1 || v === 1) ? { t: 'a', a, v } : null;
	}
	return null;
}

/** Keep only well-formed action entries; null when nothing usable remains. */
export function normalizeBindings(raw: unknown): Bindings | null {
	if (!isRecord(raw)) return null;
	const out: Bindings = {};
	for (const [id, value] of Object.entries(raw)) {
		if (!isSafeRecordKey(id) || id.trim().length === 0) continue;
		const action = normalizeAction(value);
		if (action) out[id] = action;
	}
	return Object.keys(out).length > 0 ? out : null;
}

const SELF_MODIFIER: Record<'ctrl' | 'alt' | 'shift' | 'meta', readonly string[]> = {
	ctrl: ['ControlLeft', 'ControlRight'],
	alt: ['AltLeft', 'AltRight'],
	shift: ['ShiftLeft', 'ShiftRight'],
	meta: ['MetaLeft', 'MetaRight'],
};

/**
 * Build a combo from raw input, falling back to a default. A modifier flag that
 * names the combo key itself (e.g. shift on `ShiftLeft`) is stripped: such a
 * combo could never match, mirroring comboFromEvent/comboMatches.
 */
export function normalizeCombo(raw: unknown, fallback: Readonly<Combo>): Combo {
	if (!isRecord(raw) || typeof raw.code !== 'string' || raw.code.trim().length === 0) {
		return { ...fallback };
	}
	const code = raw.code;
	const flag = (mod: keyof typeof SELF_MODIFIER): boolean =>
		bool(raw[mod], false) && !SELF_MODIFIER[mod].includes(code);
	return { code, ctrl: flag('ctrl'), alt: flag('alt'), shift: flag('shift'), meta: flag('meta') };
}

/** Normalize an optional combo, returning undefined when absent/null/invalid. */
export function normalizeOptionalCombo(raw: unknown): Combo | undefined {
	if (!isRecord(raw) || typeof raw.code !== 'string' || raw.code.trim().length === 0) {
		return undefined;
	}
	return normalizeCombo(raw, DEFAULT_UNLOCK_COMBO);
}

/** Resolve explicit unlockCombo or default (R-Ctrl when available, else Shift+F8). */
export function resolveUnlockCombo(
	unlockCombo: Combo | undefined,
	rightCtrlAvailable: boolean,
): Combo {
	return (
		unlockCombo ??
		(rightCtrlAvailable ? { ...DEFAULT_UNLOCK_COMBO } : { ...DEFAULT_UNLOCK_COMBO_FALLBACK })
	);
}

/** True when combo is plain unmodified Escape (triggers Keyboard Lock in fullscreen). */
export function isBareEscapeCombo(combo: Combo): boolean {
	return combo.code === 'Escape' && !combo.ctrl && !combo.alt && !combo.shift && !combo.meta;
}

/**
 * Map pre-v2 smoothing (tau = 25 + 240*s) to v2 smoothing (tau = 8 + 120*s),
 * preserving the user's effective filter time constant (clamped to [0, 0.95]).
 */
export function migrateV1Smoothing(oldSmoothing: number): number {
	const clampedOld = clamp(oldSmoothing, AIM_LIMITS.smoothing.min, AIM_LIMITS.smoothing.max);
	const equivalent = (17 + 240 * clampedOld) / 120;
	const pct = Math.round(
		clamp(equivalent, AIM_LIMITS.smoothing.min, AIM_LIMITS.smoothing.max) * 100,
	);
	return clamp(pct / 100, AIM_LIMITS.smoothing.min, AIM_LIMITS.smoothing.max);
}

/** Clamp every aim numeric to AIM_LIMITS, defaulting non-finite values. */
export function normalizeAimFields(src: Record<string, unknown>): Record<AimSettingKey, number> {
	const field = (key: AimSettingKey): number =>
		num(src[key], DEFAULT_AIM[key], AIM_LIMITS[key].min, AIM_LIMITS[key].max);
	return {
		sensitivity: field('sensitivity'),
		verticalScale: field('verticalScale'),
		smoothing: field('smoothing'),
		aimMin: field('aimMin'),
		aimCurve: field('aimCurve'),
	};
}

/**
 * Activation accepts keyboard codes or Mouse0..Mouse4 only.
 * Rejects wheel directions and malformed ids.
 */
export function isValidMouseLStickInput(id: string): boolean {
	if (!isSafeRecordKey(id)) return false;
	if (/^Mouse[0-4]$/.test(id)) return true;
	if (id.startsWith('Wheel') || id.startsWith('Mouse')) return false;
	// KeyboardEvent.code: non-empty, no whitespace, capped length.
	return id.length > 0 && id.length <= 40 && !/\s/.test(id);
}

/**
 * Normalize mouse→left-stick activation. One physical input cannot both
 * activate the mode and drive a controller action: the binding wins.
 */
export function normalizeMouseLStick(
	src: Record<string, unknown>,
	bindings: Bindings,
): { mouseLStickInput: string | null; mouseLStickMode: MouseLStickMode } {
	const raw = src.mouseLStickInput;
	const input =
		typeof raw === 'string' && isValidMouseLStickInput(raw) && !Object.hasOwn(bindings, raw)
			? raw
			: null;
	return {
		mouseLStickInput: input,
		mouseLStickMode: src.mouseLStickMode === 'toggle' ? 'toggle' : 'hold',
	};
}
