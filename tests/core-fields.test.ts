import { describe, expect, it } from 'vitest';
import { AIM_LIMITS, aimDisplayFill, aimDisplayValue } from '../src/core/aim-settings';
import { DEFAULT_CONFIG, normalizeConfig } from '../src/core/config';
import {
	isBareEscapeCombo,
	normalizeCombo,
	normalizeMouseLStick,
	resolveUnlockCombo,
} from '../src/core/fields';
import { createGamepadState } from '../src/core/gamepad-state';
import { createGetGamepadsOverride } from '../src/core/gamepad-api';
import { step } from '../src/core/mapper';
import {
	BundleImportError,
	bundleFromImport,
	configToProfile,
	profileToConfig,
	profilesToBundle,
} from '../src/core/profile';
import {
	clearGameDefault,
	duplicateProfile,
	normalizeGlobals,
	normalizeProfilesState,
	setGameDefault,
	setGlobalDefault,
	updateGlobals,
	updateProfile,
	validateBindPlan,
} from '../src/core/profiles';

describe('atomic field normalizers', () => {
	it('strips modifier flags that name the combo key itself', () => {
		const fallback = DEFAULT_CONFIG.toggleCombo;
		expect(
			normalizeCombo({ code: 'ShiftLeft', shift: true, ctrl: true, alt: 0, meta: 'x' }, fallback),
		).toEqual({ code: 'ShiftLeft', ctrl: true, alt: false, shift: false, meta: false });
		expect(normalizeCombo({ code: 'ControlRight', ctrl: true }, fallback).ctrl).toBe(false);
		expect(normalizeCombo({ code: 'F9', shift: true }, fallback).shift).toBe(true);
		expect(normalizeCombo({ code: '  ' }, fallback)).toEqual(fallback);
	});

	it('keeps mouse→LStick activation exclusive of bindings in Config too', () => {
		expect(normalizeMouseLStick({ mouseLStickInput: 'KeyV' }, { KeyV: { t: 'b', i: 0 } })).toEqual({
			mouseLStickInput: null,
			mouseLStickMode: 'hold',
		});
		const config = normalizeConfig({
			bindings: { KeyV: { t: 'b', i: 0 } },
			mouseLStickInput: 'KeyV',
			mouseLStickMode: 'toggle',
		});
		expect(config.mouseLStickInput).toBeNull();
		expect(config.mouseLStickMode).toBe('toggle');
	});

	it('normalizes globals without per-profile fields', () => {
		const globals = normalizeGlobals({
			enabled: false,
			showHud: false,
			locale: 'de',
			toggleCombo: { code: 'AltLeft', alt: true },
		});
		expect(globals).toEqual({
			enabled: false,
			showHud: false,
			locale: 'de',
			toggleCombo: { code: 'AltLeft', ctrl: false, alt: false, shift: false, meta: false },
			helpCombo: DEFAULT_CONFIG.helpCombo,
		});
		expect(normalizeGlobals({ showHud: true })).not.toHaveProperty('showHud');
	});

	it('aim display helpers accept just the aim fields', () => {
		const aim = {
			sensitivity: 0.018,
			verticalScale: 1,
			smoothing: 0.5,
			aimMin: 0.1,
			aimCurve: 1,
		};
		expect(aimDisplayValue(aim, 'sensitivity')).toBeCloseTo(100);
		expect(aimDisplayFill(aim, 'smoothing')).toBeGreaterThan(0);
	});

	it('resolveUnlockCombo picks R-Ctrl when available, Shift+F8 without, or explicit override', () => {
		expect(resolveUnlockCombo(undefined, true)).toEqual({
			code: 'ControlRight',
			ctrl: false,
			alt: false,
			shift: false,
			meta: false,
		});
		expect(resolveUnlockCombo(undefined, false)).toEqual({
			code: 'F8',
			ctrl: false,
			alt: false,
			shift: true,
			meta: false,
		});
		const custom = { code: 'KeyU', ctrl: false, alt: true, shift: false, meta: false };
		expect(resolveUnlockCombo(custom, true)).toEqual(custom);
		expect(resolveUnlockCombo(custom, false)).toEqual(custom);
		expect(
			isBareEscapeCombo({ code: 'Escape', ctrl: false, alt: false, shift: false, meta: false }),
		).toBe(true);
		expect(
			isBareEscapeCombo({ code: 'Escape', ctrl: false, alt: false, shift: true, meta: false }),
		).toBe(false);
		expect(isBareEscapeCombo(resolveUnlockCombo(undefined, true))).toBe(false);
		expect(isBareEscapeCombo(resolveUnlockCombo(undefined, false))).toBe(false);
	});
});

describe('no-op mutators keep state identity', () => {
	const base = normalizeProfilesState({
		revision: 3,
		profiles: [
			{ id: 'a', name: 'A' },
			{ id: 'b', name: 'B' },
		],
		globalDefaultProfileId: 'a',
		gameDefaults: { GAME1: 'b' },
	});

	it('returns the same reference for unchanged or invalid commands', () => {
		expect(clearGameDefault(base, 'MISSING')).toBe(base);
		expect(setGlobalDefault(base, 'a')).toBe(base);
		expect(setGlobalDefault(base, 'ghost')).toBe(base);
		expect(setGameDefault(base, 'GAME1', 'b')).toBe(base);
		expect(setGameDefault(base, 'GAME2', 'ghost')).toBe(base);
		expect(updateProfile(base, 'a', { name: 'A' })).toBe(base);
		expect(updateProfile(base, 'ghost', { name: 'X' })).toBe(base);
		expect(updateGlobals(base, { enabled: base.globals.enabled })).toBe(base);
	});

	it('still produces a new state for real changes', () => {
		expect(setGlobalDefault(base, 'b').globalDefaultProfileId).toBe('b');
		const renamed = updateProfile(base, 'a', { name: 'Alpha' });
		expect(renamed).not.toBe(base);
		expect(renamed.profiles[0].name).toBe('Alpha');
	});

	it('stamps fresh timestamps on duplicates', () => {
		const old = normalizeProfilesState({
			profiles: [{ id: 'a', name: 'A', createdAt: 1, updatedAt: 1 }],
		});
		const copy = duplicateProfile(old, 'a').profiles[1];
		expect(copy.name).toBe('A copy');
		expect(copy.createdAt).toBeGreaterThan(1);
		expect(copy.updatedAt).toBe(copy.createdAt);
	});

	it('reports typed bind issues', () => {
		const state = normalizeProfilesState(undefined);
		const profile = { ...state.profiles[0], bindings: { F8: { t: 'b' as const, i: 0 } } };
		const issues = validateBindPlan(state.globals, profile);
		const collision = issues.find((issue) => issue.kind === 'global-collision');
		expect(collision).toEqual({ kind: 'global-collision', inputId: 'F8', comboKind: 'toggle' });
		expect(issues.some((issue) => issue.kind === 'unmapped')).toBe(true);
	});
});

describe('profile import hardening', () => {
	it('reports newer-version for future exports even with unknown fields', () => {
		const future = { ...configToProfile(DEFAULT_CONFIG), version: 3, gyroAim: true };
		for (const read of [profileToConfig, bundleFromImport]) {
			try {
				read(future);
				expect.unreachable('future export must reject');
			} catch (error) {
				expect(error).toBeInstanceOf(BundleImportError);
				expect((error as BundleImportError).code).toBe('newer-version');
			}
		}
	});

	it('rejects a bundle passed to the single-profile importer with a typed error', () => {
		const bundle = profilesToBundle(normalizeProfilesState(undefined));
		try {
			profileToConfig(bundle);
			expect.unreachable('bundle must reject');
		} catch (error) {
			expect(error).toBeInstanceOf(BundleImportError);
			expect((error as BundleImportError).code).toBe('is-bundle');
		}
	});
});

describe('gamepad + mapper guards', () => {
	it('normalizes sparse native slots to null even while disconnected', () => {
		const state = createGamepadState();
		// eslint-disable-next-line no-sparse-arrays
		const sparse = [, undefined, null] as unknown as (Gamepad | null)[];
		const getGamepads = createGetGamepadsOverride({ native: () => sparse, state });
		const pads = getGamepads();
		expect(pads).toEqual([null, null, null]);
		expect(0 in pads).toBe(true);
	});

	it('clamps a long frame gap to 250ms so resume hitches do not stall aim', () => {
		const run = (gap: number): number => {
			const state = createGamepadState();
			step(DEFAULT_CONFIG, state, 1000);
			state.mouseDX = 40;
			step(DEFAULT_CONFIG, state, 1000 + gap);
			return state.axes[2];
		};
		expect(run(5000)).toBeCloseTo(run(250), 10);
		expect(run(5000)).toBeGreaterThan(0);
	});

	it('treats timestamp 0 as a real first tick, not "unset"', () => {
		const state = createGamepadState();
		step(DEFAULT_CONFIG, state, 0);
		expect(state.lastAimT).toBe(0);
		state.mouseDX = 10;
		step(DEFAULT_CONFIG, state, 8);
		expect(state.lastAimT).toBe(8);
		expect(state.axes[2]).toBeGreaterThan(0);
	});

	it('clamps out-of-range sensitivity inside the mapper', () => {
		const run = (sensitivity: number): number => {
			const state = createGamepadState();
			step({ ...DEFAULT_CONFIG, sensitivity }, state, 1000);
			state.mouseDX = 3;
			step({ ...DEFAULT_CONFIG, sensitivity }, state, 1016);
			return state.axes[2];
		};
		expect(run(999)).toBeCloseTo(run(AIM_LIMITS.sensitivity.max), 10);
	});
});
