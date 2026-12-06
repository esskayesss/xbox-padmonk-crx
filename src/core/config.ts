// Default configuration and defensive normalization.

import { AIM_LIMITS } from './aim-settings';
import { buildDefaultBindings } from './controller-actions';
import { BUTTON_COUNT } from './constants';
import { baseLocale, coerceLocale } from './i18n';
import { isSafeRecordKey } from './import-validation';
import { clamp } from './math';
import type { Action, Bindings, Combo, Config } from './types';

export type MouseLStickMode = 'hold' | 'toggle';

/** Built once; bindings derived from the controller-actions registry. */
export const DEFAULT_CONFIG: Config = {
	enabled: true,
	showHud: true,
	locale: baseLocale,
	sensitivity: 0.0144,
	smoothing: 0.12,
	aimMin: 0.12,
	aimCurve: 0.75,
	invertY: false,
	lockPointerOnClick: true,
	mouseLStickInput: null,
	mouseLStickMode: 'hold',
	toggleCombo: { code: 'F8', ctrl: false, alt: false, shift: false, meta: false },
	// Shift+F9 avoids xCloud's stream HUD ("Press F9 to view remaining playtime").
	helpCombo: { code: 'F9', ctrl: false, alt: false, shift: true, meta: false },
	bindings: buildDefaultBindings(),
};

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

function normalizeMouseLStickInput(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	return isValidMouseLStickInput(raw) ? raw : null;
}

function normalizeMouseLStickMode(raw: unknown): MouseLStickMode {
	return raw === 'toggle' ? 'toggle' : 'hold';
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Coerce to a finite number, falling back to a default, then clamp to range. */
function num(value: unknown, fallback: number, lo: number, hi: number): number {
	const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
	return clamp(n, lo, hi);
}

function bool(value: unknown, fallback: boolean): boolean {
	return typeof value === 'boolean' ? value : fallback;
}

/** Validate a single action shape; returns null if malformed. */
function normalizeAction(raw: unknown): Action | null {
	if (!isRecord(raw)) return null;
	if (raw.t === 'b') {
		const i = raw.i;
		if (typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < BUTTON_COUNT) {
			return { t: 'b', i };
		}
		return null;
	}
	if (raw.t === 'a') {
		const a = raw.a;
		const v = raw.v;
		if ((a === 0 || a === 1) && (v === -1 || v === 1)) return { t: 'a', a, v };
		return null;
	}
	return null;
}

/** Keep only well-formed action entries from a raw bindings object. */
function normalizeBindings(raw: unknown): Bindings | null {
	if (!isRecord(raw)) return null;
	const out: Bindings = {};
	for (const [id, value] of Object.entries(raw)) {
		if (!isSafeRecordKey(id) || id.trim().length === 0) continue;
		const action = normalizeAction(value);
		if (action) out[id] = action;
	}
	return Object.keys(out).length > 0 ? out : null;
}

/** Build a combo from raw input, falling back to a default. */
function normalizeCombo(raw: unknown, fallback: Combo): Combo {
	if (!isRecord(raw) || typeof raw.code !== 'string' || raw.code.trim().length === 0) {
		return { ...fallback };
	}
	return {
		code: raw.code,
		ctrl: bool(raw.ctrl, false),
		alt: bool(raw.alt, false),
		shift: bool(raw.shift, false),
		meta: bool(raw.meta, false),
	};
}

/**
 * Merge a raw (possibly partial / untrusted) config over the defaults.
 * Clamps numerics, coerces booleans, recovers empty bindings, and derives the
 * toggle combo from a legacy toggleKey-only profile (REBUILD.md bug item 4).
 */
export function normalizeConfig(raw: unknown): Config {
	const src = isRecord(raw) ? raw : {};

	// Legacy migration: old profiles stored only `toggleKey` (a bare code). Read
	// it off the raw input solely to derive a combo when no explicit toggleCombo
	// is present. `toggleKey` is no longer a persisted Config field.
	const legacyToggleKey =
		typeof src.toggleKey === 'string' ? src.toggleKey : DEFAULT_CONFIG.toggleCombo.code;

	// Prefer an explicit toggleCombo; otherwise derive from the legacy toggleKey.
	const toggleCombo = isRecord(src.toggleCombo)
		? normalizeCombo(src.toggleCombo, DEFAULT_CONFIG.toggleCombo)
		: normalizeCombo(
				{ code: legacyToggleKey, ctrl: false, alt: false, shift: false, meta: false },
				DEFAULT_CONFIG.toggleCombo,
			);

	const bindings = normalizeBindings(src.bindings) ?? buildDefaultBindings();

	return {
		enabled: bool(src.enabled, DEFAULT_CONFIG.enabled),
		showHud: bool(src.showHud, DEFAULT_CONFIG.showHud),
		locale: coerceLocale(src.locale),
		sensitivity: num(
			src.sensitivity,
			DEFAULT_CONFIG.sensitivity,
			AIM_LIMITS.sensitivity.min,
			AIM_LIMITS.sensitivity.max,
		),
		smoothing: num(
			src.smoothing,
			DEFAULT_CONFIG.smoothing,
			AIM_LIMITS.smoothing.min,
			AIM_LIMITS.smoothing.max,
		),
		aimMin: num(src.aimMin, DEFAULT_CONFIG.aimMin, AIM_LIMITS.aimMin.min, AIM_LIMITS.aimMin.max),
		aimCurve: num(
			src.aimCurve,
			DEFAULT_CONFIG.aimCurve,
			AIM_LIMITS.aimCurve.min,
			AIM_LIMITS.aimCurve.max,
		),
		invertY: bool(src.invertY, DEFAULT_CONFIG.invertY),
		lockPointerOnClick: bool(src.lockPointerOnClick, DEFAULT_CONFIG.lockPointerOnClick),
		mouseLStickInput: normalizeMouseLStickInput(src.mouseLStickInput),
		mouseLStickMode: normalizeMouseLStickMode(src.mouseLStickMode),
		toggleCombo,
		helpCombo: normalizeCombo(src.helpCombo, DEFAULT_CONFIG.helpCombo),
		bindings,
	};
}
