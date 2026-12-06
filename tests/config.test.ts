import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, isValidMouseLStickInput, normalizeConfig } from '../src/core/config';
import type { Bindings } from '../src/core/types';

// Legacy DEFAULT_CONFIG.bindings, transcribed from .local/legacy/inject.js.
const EXPECTED_BINDINGS: Bindings = {
	KeyW: { t: 'a', a: 1, v: -1 },
	KeyS: { t: 'a', a: 1, v: 1 },
	KeyA: { t: 'a', a: 0, v: -1 },
	KeyD: { t: 'a', a: 0, v: 1 },
	Space: { t: 'b', i: 0 },
	ControlLeft: { t: 'b', i: 1 },
	KeyR: { t: 'b', i: 2 },
	KeyF: { t: 'b', i: 3 },
	KeyQ: { t: 'b', i: 4 },
	KeyE: { t: 'b', i: 5 },
	Mouse2: { t: 'b', i: 6 },
	Mouse0: { t: 'b', i: 7 },
	ShiftLeft: { t: 'b', i: 10 },
	KeyC: { t: 'b', i: 11 },
	Tab: { t: 'b', i: 8 },
	Enter: { t: 'b', i: 9 },
	Backquote: { t: 'b', i: 16 },
	ArrowUp: { t: 'b', i: 12 },
	ArrowDown: { t: 'b', i: 13 },
	ArrowLeft: { t: 'b', i: 14 },
	ArrowRight: { t: 'b', i: 15 },
	Digit1: { t: 'b', i: 12 },
	Digit2: { t: 'b', i: 13 },
	Digit3: { t: 'b', i: 14 },
	Digit4: { t: 'b', i: 15 },
};

describe('DEFAULT_CONFIG', () => {
	it('bindings match the legacy map exactly', () => {
		expect(DEFAULT_CONFIG.bindings).toEqual(EXPECTED_BINDINGS);
	});

	it('scalar defaults match the spec', () => {
		expect(DEFAULT_CONFIG.enabled).toBe(true);
		expect(DEFAULT_CONFIG.showHud).toBe(true);
		expect(DEFAULT_CONFIG.sensitivity).toBe(0.027);
		expect(DEFAULT_CONFIG.verticalScale).toBe(1.2);
		expect(DEFAULT_CONFIG.smoothing).toBe(0.12);
		expect(DEFAULT_CONFIG.aimMin).toBe(0.3);
		expect(DEFAULT_CONFIG.aimCurve).toBe(0.55);
		expect(DEFAULT_CONFIG.invertY).toBe(false);
		expect(DEFAULT_CONFIG.lockPointerOnClick).toBe(true);
		expect(DEFAULT_CONFIG.rawMouseInput).toBe(false);
		expect(DEFAULT_CONFIG.mouseLStickInput).toBeNull();
		expect(DEFAULT_CONFIG.mouseLStickMode).toBe('hold');
		expect(DEFAULT_CONFIG.toggleCombo).toEqual({
			code: 'F8',
			ctrl: false,
			alt: false,
			shift: false,
			meta: false,
		});
		expect(DEFAULT_CONFIG.helpCombo).toEqual({
			code: 'F9',
			ctrl: false,
			alt: false,
			shift: true,
			meta: false,
		});
	});
});

describe('normalizeConfig', () => {
	it('returns full defaults for empty / garbage input', () => {
		expect(normalizeConfig({})).toEqual(DEFAULT_CONFIG);
		expect(normalizeConfig(null)).toEqual(DEFAULT_CONFIG);
		expect(normalizeConfig('nope')).toEqual(DEFAULT_CONFIG);
	});

	it('clamps out-of-range numerics', () => {
		const high = normalizeConfig({
			sensitivity: 999,
			verticalScale: 99,
			smoothing: 5,
			aimMin: 9,
			aimCurve: 100,
		});
		expect(high.sensitivity).toBe(0.09);
		expect(high.verticalScale).toBe(2.5);
		expect(high.smoothing).toBe(0.95);
		expect(high.aimMin).toBe(0.5);
		expect(high.aimCurve).toBe(2);

		const low = normalizeConfig({
			sensitivity: -1,
			verticalScale: -1,
			smoothing: -1,
			aimMin: -1,
			aimCurve: 0,
		});
		expect(low.sensitivity).toBe(0.0018);
		expect(low.verticalScale).toBe(0.25);
		expect(low.smoothing).toBe(0);
		expect(low.aimMin).toBe(0);
		expect(low.aimCurve).toBe(0.25);
	});

	it('fills missing fields from defaults', () => {
		const c = normalizeConfig({ sensitivity: 0.03 });
		expect(c.sensitivity).toBe(0.03);
		expect(c.smoothing).toBe(DEFAULT_CONFIG.smoothing);
		expect(c.bindings).toEqual(DEFAULT_CONFIG.bindings);
	});

	it('recovers empty / missing bindings to defaults', () => {
		expect(normalizeConfig({ bindings: {} }).bindings).toEqual(DEFAULT_CONFIG.bindings);
		expect(normalizeConfig({ bindings: 'bad' }).bindings).toEqual(DEFAULT_CONFIG.bindings);
	});

	it('drops malformed and out-of-bounds binding entries but keeps valid ones', () => {
		const c = normalizeConfig({
			bindings: {
				KeyJ: { t: 'b', i: 3 },
				KeyK: { t: 'x' },
				KeyL: { t: 'a', a: 9, v: 2 },
				KeyNeg: { t: 'b', i: -1 },
				KeyOver: { t: 'b', i: 17 },
				KeyHuge: { t: 'b', i: 99 },
				KeyFloat: { t: 'b', i: 1.5 },
				KeyMin: { t: 'b', i: 0 },
				KeyMax: { t: 'b', i: 16 },
			},
		});
		expect(c.bindings).toEqual({
			KeyJ: { t: 'b', i: 3 },
			KeyMin: { t: 'b', i: 0 },
			KeyMax: { t: 'b', i: 16 },
		});
	});

	it('skips prototype keys when normalizing bindings', () => {
		const raw = JSON.parse(
			'{"bindings":{"__proto__":{"t":"b","i":0},"constructor":{"t":"b","i":1},"prototype":{"t":"b","i":2},"KeyW":{"t":"b","i":0}}}',
		);
		const c = normalizeConfig(raw);
		expect(Object.keys(c.bindings)).toEqual(['KeyW']);
		expect(Object.hasOwn(c.bindings, 'constructor')).toBe(false);
		expect(Object.hasOwn(c.bindings, 'prototype')).toBe(false);
	});

	it('derives toggleCombo from a legacy toggleKey-only profile', () => {
		const c = normalizeConfig({ toggleKey: 'F10' });
		expect(c.toggleCombo).toEqual({
			code: 'F10',
			ctrl: false,
			alt: false,
			shift: false,
			meta: false,
		});
	});

	it('prefers an explicit toggleCombo over toggleKey', () => {
		const c = normalizeConfig({
			toggleKey: 'F10',
			toggleCombo: { code: 'KeyP', ctrl: true, alt: false, shift: false, meta: false },
		});
		expect(c.toggleCombo).toEqual({
			code: 'KeyP',
			ctrl: true,
			alt: false,
			shift: false,
			meta: false,
		});
	});

	it('defaults missing mouse→LStick fields to null + hold', () => {
		const c = normalizeConfig({ sensitivity: 0.02 });
		expect(c.mouseLStickInput).toBeNull();
		expect(c.mouseLStickMode).toBe('hold');
	});

	it('keeps valid keyboard and mouse activation inputs', () => {
		expect(normalizeConfig({ mouseLStickInput: 'KeyV' }).mouseLStickInput).toBe('KeyV');
		expect(normalizeConfig({ mouseLStickInput: 'Mouse3' }).mouseLStickInput).toBe('Mouse3');
		expect(normalizeConfig({ mouseLStickMode: 'toggle' }).mouseLStickMode).toBe('toggle');
	});

	it('rejects wheel and malformed activation inputs', () => {
		expect(normalizeConfig({ mouseLStickInput: 'WheelUp' }).mouseLStickInput).toBeNull();
		expect(normalizeConfig({ mouseLStickInput: 'Mouse9' }).mouseLStickInput).toBeNull();
		expect(normalizeConfig({ mouseLStickInput: ' ' }).mouseLStickInput).toBeNull();
		expect(normalizeConfig({ mouseLStickInput: 12 }).mouseLStickInput).toBeNull();
		expect(normalizeConfig({ mouseLStickMode: 'weird' }).mouseLStickMode).toBe('hold');
	});
	it('normalizes showHud to boolean defaulting to true', () => {
		expect(normalizeConfig({ showHud: false }).showHud).toBe(false);
		expect(normalizeConfig({ showHud: true }).showHud).toBe(true);
		expect(normalizeConfig({ showHud: 'no' }).showHud).toBe(true);
	});

	it('falls back when toggleCombo.code is empty or bindings is an array', () => {
		const c = normalizeConfig({
			toggleCombo: { code: '  ', ctrl: false, alt: false, shift: false, meta: false },
			bindings: [{ t: 'b', i: 0 }],
		});
		expect(c.toggleCombo).toEqual(DEFAULT_CONFIG.toggleCombo);
		expect(c.bindings).toEqual(DEFAULT_CONFIG.bindings);
	});
});

describe('isValidMouseLStickInput', () => {
	it('accepts keyboard codes and Mouse0..Mouse4 only', () => {
		expect(isValidMouseLStickInput('KeyV')).toBe(true);
		expect(isValidMouseLStickInput('Space')).toBe(true);
		expect(isValidMouseLStickInput('Mouse0')).toBe(true);
		expect(isValidMouseLStickInput('Mouse4')).toBe(true);
		expect(isValidMouseLStickInput('WheelUp')).toBe(false);
		expect(isValidMouseLStickInput('WheelDown')).toBe(false);
		expect(isValidMouseLStickInput('Mouse5')).toBe(false);
		expect(isValidMouseLStickInput('')).toBe(false);
		expect(isValidMouseLStickInput('__proto__')).toBe(false);
		expect(isValidMouseLStickInput('constructor')).toBe(false);
		expect(isValidMouseLStickInput('prototype')).toBe(false);
	});
});
