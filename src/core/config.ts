// Default configuration and defensive normalization of a flat Config.
// Every field goes through the same atomic primitives as Profile/Globals.

import { buildDefaultBindings } from './controller-actions';
import {
	DEFAULT_AIM,
	DEFAULT_HELP_COMBO,
	DEFAULT_TOGGLE_COMBO,
	bool,
	normalizeAimFields,
	normalizeBindings,
	normalizeCombo,
	normalizeMouseLStick,
	normalizeOptionalCombo,
} from './fields';
import { baseLocale, coerceLocale } from './i18n';
import { isRecord } from './import-validation';
import type { Config } from './types';

export { isValidMouseLStickInput, type MouseLStickMode } from './fields';

/** Built once; bindings derived from the controller-actions registry. */
export const DEFAULT_CONFIG: Config = {
	enabled: true,
	showHud: true,
	locale: baseLocale,
	...DEFAULT_AIM,
	invertY: false,
	lockPointerOnClick: true,
	rawMouseInput: false,
	mouseLStickInput: null,
	mouseLStickMode: 'hold',
	toggleCombo: { ...DEFAULT_TOGGLE_COMBO },
	helpCombo: { ...DEFAULT_HELP_COMBO },
	bindings: buildDefaultBindings(),
};

/**
 * Merge a raw (possibly partial / untrusted) config over the defaults.
 * Clamps numerics, coerces booleans, recovers empty bindings, keeps the
 * mouse→LStick activation exclusive of bindings, and derives the toggle combo
 * from a legacy toggleKey-only document.
 */
export function normalizeConfig(raw: unknown): Config {
	const src = isRecord(raw) ? raw : {};

	// Legacy migration: old documents stored only `toggleKey` (a bare code).
	const toggleCombo = isRecord(src.toggleCombo)
		? normalizeCombo(src.toggleCombo, DEFAULT_TOGGLE_COMBO)
		: normalizeCombo(
				{ code: typeof src.toggleKey === 'string' ? src.toggleKey : DEFAULT_TOGGLE_COMBO.code },
				DEFAULT_TOGGLE_COMBO,
			);
	const bindings = normalizeBindings(src.bindings) ?? buildDefaultBindings();
	const unlockCombo = normalizeOptionalCombo(src.unlockCombo);

	return {
		enabled: bool(src.enabled, DEFAULT_CONFIG.enabled),
		showHud: bool(src.showHud, DEFAULT_CONFIG.showHud),
		locale: coerceLocale(src.locale),
		...normalizeAimFields(src),
		invertY: bool(src.invertY, DEFAULT_CONFIG.invertY),
		lockPointerOnClick: bool(src.lockPointerOnClick, DEFAULT_CONFIG.lockPointerOnClick),
		rawMouseInput: bool(src.rawMouseInput, DEFAULT_CONFIG.rawMouseInput),
		...normalizeMouseLStick(src, bindings),
		toggleCombo,
		helpCombo: normalizeCombo(src.helpCombo, DEFAULT_HELP_COMBO),
		...(unlockCombo ? { unlockCombo } : {}),
		bindings,
	};
}
