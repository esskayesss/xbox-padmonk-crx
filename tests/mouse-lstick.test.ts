import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, normalizeConfig } from '../src/core/config';
import { clearInputs, clearMouseAim, createGamepadState } from '../src/core/gamepad-state';
import { step } from '../src/core/mapper';
import {
	BundleImportError,
	configToProfile,
	profileToConfig,
	profilesToBundle,
	bundleFromImport,
} from '../src/core/profile';
import {
	createProfile,
	duplicateProfile,
	normalizeProfilesState,
	projectProfileConfig,
	validateBindPlan,
} from '../src/core/profiles';
import {
	hasProfileDraftChanges,
	profilePatch,
	rebaseProfileDraft,
} from '../src/options/settings-drafts';
import { configFromDraft, importedDraftValues } from '../src/options/settings-profile-projection';

describe('mouse→LStick profile defaults / projection', () => {
	it('new and normalized profiles default to null + hold', () => {
		const state = normalizeProfilesState(undefined);
		expect(state.profiles[0].mouseLStickInput).toBeNull();
		expect(state.profiles[0].mouseLStickMode).toBe('hold');
		const created = createProfile('Aim');
		expect(created.mouseLStickInput).toBeNull();
		expect(created.mouseLStickMode).toBe('hold');
	});

	it('legacy profiles missing fields normalize safely', () => {
		const state = normalizeProfilesState({
			profiles: [
				{
					id: 'legacy',
					name: 'Legacy',
					bindings: DEFAULT_CONFIG.bindings,
					sensitivity: 0.01,
					smoothing: 0.1,
					aimMin: 0.1,
					aimCurve: 0.8,
					invertY: false,
					lockPointerOnClick: true,
				},
			],
		});
		expect(state.profiles[0].mouseLStickInput).toBeNull();
		expect(state.profiles[0].mouseLStickMode).toBe('hold');
	});

	it('projectProfileConfig and draft projection thread fields', () => {
		const state = normalizeProfilesState({
			profiles: [
				{
					id: 'p1',
					name: 'P1',
					bindings: DEFAULT_CONFIG.bindings,
					mouseLStickInput: 'KeyV',
					mouseLStickMode: 'toggle',
				},
			],
		});
		const cfg = projectProfileConfig(state, 'p1');
		expect(cfg.mouseLStickInput).toBe('KeyV');
		expect(cfg.mouseLStickMode).toBe('toggle');

		const draft = configFromDraft(state.globals, state.profiles[0]);
		expect(draft.mouseLStickInput).toBe('KeyV');
		expect(importedDraftValues(draft).profile.mouseLStickMode).toBe('toggle');
	});

	it('create/duplicate preserve activation fields', () => {
		const base = createProfile('Base', {
			mouseLStickInput: 'Mouse4',
			mouseLStickMode: 'toggle',
		});
		expect(base.mouseLStickInput).toBe('Mouse4');
		expect(base.mouseLStickMode).toBe('toggle');
		const state = normalizeProfilesState({ profiles: [base] });
		const next = duplicateProfile(state, base.id);
		const copy = next.profiles.find((p) => p.id !== base.id)!;
		expect(copy.mouseLStickInput).toBe('Mouse4');
		expect(copy.mouseLStickMode).toBe('toggle');
	});
});

describe('mouse→LStick import/export', () => {
	it('single-profile round-trip preserves activation fields', () => {
		const cfg = normalizeConfig({
			...DEFAULT_CONFIG,
			mouseLStickInput: 'KeyB',
			mouseLStickMode: 'toggle',
		});
		const exported = configToProfile(cfg);
		const imported = profileToConfig(exported);
		expect(imported.mouseLStickInput).toBe('KeyB');
		expect(imported.mouseLStickMode).toBe('toggle');
	});

	it('bundle round-trip preserves activation fields', () => {
		const before = normalizeProfilesState({
			profiles: [
				{
					id: 'a',
					name: 'A',
					bindings: DEFAULT_CONFIG.bindings,
					mouseLStickInput: 'KeyV',
					mouseLStickMode: 'toggle',
				},
			],
		});
		const after = bundleFromImport(profilesToBundle(before));
		expect(after.profiles[0].mouseLStickInput).toBe('KeyV');
		expect(after.profiles[0].mouseLStickMode).toBe('toggle');
	});

	it('normalization preserves controller binding and clears a colliding activation', () => {
		const state = normalizeProfilesState({
			profiles: [
				{
					id: 'collision',
					name: 'Collision',
					bindings: { KeyV: { t: 'b', i: 0 } },
					mouseLStickInput: 'KeyV',
					mouseLStickMode: 'toggle',
				},
			],
		});
		expect(state.profiles[0].bindings.KeyV).toEqual({ t: 'b', i: 0 });
		expect(state.profiles[0].mouseLStickInput).toBeNull();
	});

	it('single-profile import clears activation colliding with a controller binding', () => {
		const cfg = normalizeConfig({
			...DEFAULT_CONFIG,
			bindings: { KeyV: { t: 'b', i: 0 } },
			mouseLStickInput: 'KeyV',
			mouseLStickMode: 'toggle',
		});
		expect(importedDraftValues(cfg).profile.mouseLStickInput).toBeNull();
	});

	it('current bundle import rejects activation colliding with a controller binding', () => {
		const raw = profilesToBundle(normalizeProfilesState(undefined));
		raw.profiles[0].bindings = { KeyV: { t: 'b', i: 0 } };
		raw.profiles[0].mouseLStickInput = 'KeyV';
		raw.profiles[0].mouseLStickMode = 'toggle';
		expect(() => bundleFromImport(raw)).toThrow(BundleImportError);
	});

	it('v1 bundle import clears activation colliding with a controller binding', () => {
		const raw = profilesToBundle(normalizeProfilesState(undefined)) as unknown as Record<
			string,
			unknown
		> & { profiles: Record<string, unknown>[] };
		raw.version = 1;
		raw.profiles[0].bindings = { KeyV: { t: 'b', i: 0 } };
		raw.profiles[0].mouseLStickInput = 'KeyV';
		const after = bundleFromImport(raw);
		expect(after.profiles[0].bindings.KeyV).toEqual({ t: 'b', i: 0 });
		expect(after.profiles[0].mouseLStickInput).toBeNull();
	});

	it('historical bundle without fields imports as unbound hold', () => {
		const historical = {
			version: 1,
			kind: 'padmonk-bundle',
			profiles: [
				{
					id: 'old',
					name: 'Old',
					bindings: { KeyW: { t: 'a', a: 1, v: -1 } },
					sensitivity: 80,
					smoothing: 12,
					aimMin: 12,
					aimCurve: 25,
					invertY: false,
					lockPointerOnClick: true,
				},
			],
			globals: {
				enabled: true,
				locale: 'en',
				toggleCombo: { code: 'F8', ctrl: false, alt: false, shift: false, meta: false },
				helpCombo: { code: 'F9', ctrl: false, alt: false, shift: false, meta: false },
			},
			globalDefaultProfileId: 'old',
			gameDefaults: {},
			seenGames: {},
		};
		const state = bundleFromImport(historical);
		expect(state.profiles[0].mouseLStickInput).toBeNull();
		expect(state.profiles[0].mouseLStickMode).toBe('hold');
	});

	it('legacy single-profile document without fields normalizes unbound hold', () => {
		const imported = profileToConfig({
			enabled: true,
			locale: 'en',
			sensitivity: 80,
			smoothing: 12,
			aimMin: 12,
			aimCurve: 25,
			invertY: false,
			lockPointerOnClick: true,
			toggleCombo: { code: 'F8', ctrl: false, alt: false, shift: false, meta: false },
			helpCombo: { code: 'F9', ctrl: false, alt: false, shift: false, meta: false },
			bindings: { KeyW: { t: 'a', a: 1, v: -1 } },
			version: 2,
		});
		expect(imported.mouseLStickInput).toBeNull();
		expect(imported.mouseLStickMode).toBe('hold');
	});
});

describe('mouse→LStick draft patch / rebase', () => {
	it('profilePatch includes activation field changes', () => {
		const state = normalizeProfilesState(undefined);
		const base = state.profiles[0];
		const draft = { ...base, mouseLStickInput: 'KeyV', mouseLStickMode: 'toggle' as const };
		expect(profilePatch(base, draft)).toEqual({
			mouseLStickInput: 'KeyV',
			mouseLStickMode: 'toggle',
		});
		expect(hasProfileDraftChanges(base, draft)).toBe(true);
	});

	it('rebase preserves local activation edit over unrelated authority change', () => {
		const state = normalizeProfilesState(undefined);
		const oldBase = structuredClone(state.profiles[0]);
		const draft = { ...structuredClone(oldBase), mouseLStickInput: 'KeyV' as string | null };
		const fresh = { ...structuredClone(oldBase), smoothing: 0.4 };
		const rebased = rebaseProfileDraft(oldBase, draft, fresh);
		expect(rebased.draft.mouseLStickInput).toBe('KeyV');
		expect(rebased.draft.smoothing).toBe(0.4);
		expect(rebased.dirty).toBe(true);
	});
});

describe('mouse→LStick runtime latch cleanup', () => {
	it('clearInputs clears hold but keeps toggle latch', () => {
		const s = createGamepadState();
		s.mouseLStickHoldDown = true;
		s.mouseLStickToggleOn = true;
		clearInputs(s);
		expect(s.mouseLStickHoldDown).toBe(false);
		expect(s.mouseLStickToggleOn).toBe(true);
	});

	it('pointer-lock loss clears residual aim, keeps toggle, zeros mouse axes', () => {
		const cfg = normalizeConfig({
			...DEFAULT_CONFIG,
			mouseLStickInput: 'KeyV',
			mouseLStickMode: 'toggle',
			smoothing: 0,
		});
		const s = createGamepadState();
		s.mouseLStickToggleOn = true;
		s.mouseDX = 120;
		s.mouseDY = 40;
		s.velX = 800;
		s.velY = 200;
		step(cfg, s, 16);
		expect(s.axes[0]).toBeGreaterThan(0);
		expect(s.axes[2]).toBe(0);

		// Simulate lock loss: clear integrator only (held keys + toggle stay).
		clearMouseAim(s);
		expect(s.mouseLStickToggleOn).toBe(true);
		expect(s.mouseDX).toBe(0);
		expect(s.velX).toBe(0);
		step(cfg, s, 32);
		expect(s.axes[0]).toBe(0);
		expect(s.axes[1]).toBe(0);
		expect(s.axes[2]).toBe(0);
		expect(s.axes[3]).toBe(0);
		expect(s.mouseLStickToggleOn).toBe(true);
	});
});

describe('mouse→LStick global-collision policy', () => {
	it('validateBindPlan flags activation colliding with toggle/help', () => {
		const state = normalizeProfilesState(undefined);
		const draft = {
			...state.profiles[0],
			mouseLStickInput: 'F8',
		};
		const issues = validateBindPlan(state.globals, draft);
		expect(issues).toContainEqual({
			kind: 'global-collision',
			inputId: 'F8',
			comboKind: 'toggle',
		});
	});

	it('single-profile import strips colliding activation', () => {
		const cfg = normalizeConfig({
			...DEFAULT_CONFIG,
			mouseLStickInput: 'F8',
			mouseLStickMode: 'toggle',
			toggleCombo: { code: 'F8', ctrl: false, alt: false, shift: false, meta: false },
		});
		const imported = importedDraftValues(cfg);
		expect(imported.profile.mouseLStickInput).toBeNull();
		expect(imported.profile.mouseLStickMode).toBe('toggle');
	});

	it('bundle import strips colliding activation like controller binds', () => {
		const raw = {
			version: 1,
			kind: 'padmonk-bundle',
			profiles: [
				{
					id: 'p',
					name: 'P',
					bindings: { KeyW: { t: 'a', a: 1, v: -1 }, F8: { t: 'b', i: 0 } },
					sensitivity: 80,
					smoothing: 12,
					aimMin: 12,
					aimCurve: 25,
					invertY: false,
					lockPointerOnClick: true,
					mouseLStickInput: 'F9',
					mouseLStickMode: 'toggle',
				},
			],
			globals: {
				enabled: true,
				locale: 'en',
				toggleCombo: { code: 'F8', ctrl: false, alt: false, shift: false, meta: false },
				helpCombo: { code: 'F9', ctrl: false, alt: false, shift: false, meta: false },
			},
			globalDefaultProfileId: 'p',
			gameDefaults: {},
			seenGames: {},
		};
		const state = bundleFromImport(raw);
		expect(state.profiles[0].bindings.F8).toBeUndefined();
		expect(state.profiles[0].mouseLStickInput).toBeNull();
		expect(state.profiles[0].mouseLStickMode).toBe('toggle');
	});
});
