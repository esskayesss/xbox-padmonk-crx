import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import { configToProfile, PROFILE_VERSION, profileToConfig } from '../src/core/profile';

describe('configToProfile', () => {
	it('encodes default aim fields as clean display integers + version marker', () => {
		const p = configToProfile(DEFAULT_CONFIG);
		expect(p.version).toBe(PROFILE_VERSION);
		expect(p.version).toBe(2);
		expect(p.sensitivity).toBe(150);
		expect(p.verticalScale).toBe(120);
		expect(p.smoothing).toBe(12);
		expect(p.aimMin).toBe(30);
		expect(p.aimCurve).toBe(45);
		// non-aim fields carried through unchanged
		expect(p.enabled).toBe(DEFAULT_CONFIG.enabled);
		expect(p.locale).toBe(DEFAULT_CONFIG.locale);
		expect(p.invertY).toBe(DEFAULT_CONFIG.invertY);
		expect(p.lockPointerOnClick).toBe(DEFAULT_CONFIG.lockPointerOnClick);
		expect(p.rawMouseInput).toBe(DEFAULT_CONFIG.rawMouseInput);
		expect(p.toggleCombo).toEqual(DEFAULT_CONFIG.toggleCombo);
		expect(p.helpCombo).toEqual(DEFAULT_CONFIG.helpCombo);
		expect(p.bindings).toEqual(DEFAULT_CONFIG.bindings);
	});
});

describe('profileToConfig round-trip', () => {
	it('configToProfile -> profileToConfig restores DEFAULT_CONFIG', () => {
		const back = profileToConfig(configToProfile(DEFAULT_CONFIG));
		// aim fields are lossless for defaults but guard float error
		expect(back.sensitivity).toBeCloseTo(DEFAULT_CONFIG.sensitivity, 10);
		expect(back.smoothing).toBeCloseTo(DEFAULT_CONFIG.smoothing, 10);
		expect(back.aimMin).toBeCloseTo(DEFAULT_CONFIG.aimMin, 10);
		expect(back.aimCurve).toBeCloseTo(DEFAULT_CONFIG.aimCurve, 10);
		// everything else exact
		const { sensitivity, smoothing, aimMin, aimCurve, ...restBack } = back;
		const {
			sensitivity: _s,
			smoothing: _sm,
			aimMin: _am,
			aimCurve: _ac,
			...restDefault
		} = DEFAULT_CONFIG;
		void sensitivity;
		void smoothing;
		void aimMin;
		void aimCurve;
		void _s;
		void _sm;
		void _am;
		void _ac;
		expect(restBack).toEqual(restDefault);
	});
});

describe('profileToConfig legacy / unmarked imports', () => {
	it('accepts structurally valid unversioned config with meaningful data', () => {
		expect(profileToConfig({ sensitivity: 0.03 })).toMatchObject({ sensitivity: 0.03 });
	});

	it('rejects versioned legacy and garbage documents', () => {
		for (const raw of [{ version: 1, sensitivity: 0.03 }, null, 'nope', undefined]) {
			expect(() => profileToConfig(raw)).toThrow();
		}
	});
});

describe('profileToConfig v2 display decoding', () => {
	it('clamps out-of-range display values via normalizeConfig', () => {
		const c = profileToConfig({ ...configToProfile(DEFAULT_CONFIG), sensitivity: 999 });
		// 999% display -> raw clamps to AIM_LIMITS.sensitivity.max
		expect(c.sensitivity).toBe(0.09);
	});

	it('rejects incomplete or non-finite marked profile instead of defaulting fields', () => {
		expect(() => profileToConfig({ version: 2, sensitivity: 80 })).toThrow();
		expect(() =>
			profileToConfig({ ...configToProfile(DEFAULT_CONFIG), sensitivity: NaN }),
		).toThrow();
	});

	it('decodes a full v2 profile back to raw config', () => {
		const c = profileToConfig({
			...configToProfile(DEFAULT_CONFIG),
			sensitivity: 80,
			verticalScale: 100,
			smoothing: 12,
			aimMin: 12,
			aimCurve: 25,
		});
		expect(c.sensitivity).toBeCloseTo(0.0144, 10);
		expect(c.smoothing).toBeCloseTo(0.12, 10);
		expect(c.aimMin).toBeCloseTo(0.12, 10);
		expect(c.aimCurve).toBeCloseTo(0.75, 10);
		expect(c.verticalScale).toBe(1);
	});

	it('decodes legacy v2 exports that omit verticalScale and rawMouseInput', () => {
		const legacyV2 = configToProfile(DEFAULT_CONFIG);
		delete legacyV2.verticalScale;
		delete legacyV2.rawMouseInput;
		const decoded = profileToConfig(legacyV2);
		expect(decoded.verticalScale).toBe(1.2);
		expect(decoded.rawMouseInput).toBe(false);
	});
});
