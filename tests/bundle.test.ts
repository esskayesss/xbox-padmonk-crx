import { describe, expect, it } from 'vitest';
import {
	BUNDLE_VERSION,
	bundleFromImport,
	configToProfile,
	profilesToBundle,
} from '../src/core/profile';
import { DEFAULT_CONFIG } from '../src/core/config';
import { normalizeProfilesState, type ProfilesState } from '../src/core/profiles';
import legacyV1Collisions from './fixtures/bundle-v1-global-shortcut-collisions.json';

/** Build a realistic multi-profile state with custom aim, defaults, registries. */
function buildState(): ProfilesState {
	return normalizeProfilesState({
		profiles: [
			{
				id: 'pa',
				name: 'FPS',
				bindings: { KeyW: { t: 'a', a: 1, v: -1 }, Mouse0: { t: 'b', i: 7 } },
				// raw mapper constants (mid-range, survive a display round-trip)
				sensitivity: 0.0144,
				smoothing: 0.12,
				aimMin: 0.12,
				aimCurve: 0.75,
				invertY: true,
				lockPointerOnClick: false,
			},
			{
				id: 'pb',
				name: 'Racing',
				bindings: { KeyS: { t: 'a', a: 1, v: 1 } },
				sensitivity: 0.03,
				smoothing: 0.5,
				aimMin: 0.05,
				aimCurve: 1.0,
				invertY: false,
				lockPointerOnClick: true,
			},
			{
				id: 'pc',
				name: 'Default',
				bindings: { KeyA: { t: 'a', a: 0, v: -1 } },
				sensitivity: 0.02,
				smoothing: 0.2,
				aimMin: 0.1,
				aimCurve: 0.5,
				invertY: false,
				lockPointerOnClick: false,
			},
		],
		globalDefaultProfileId: 'pb',
		gameDefaults: { '9NCJSXWZTP88': 'pa', C17GQF31D617: 'pb' },
		seenGames: {
			'9NCJSXWZTP88': {
				name: 'Starfield',
				slug: 'starfield',
				lastSeen: 1700000000000,
				imageUrl: 'https://store-images.s-microsoft.com/image/apps.123/starfield',
				imageKind: 'poster',
				surface: 'xbox-play',
				locale: 'en-US',
			},
			C17GQF31D617: {
				name: 'Forza',
				slug: 'forza-horizon-5',
				lastSeen: 1700000001000,
				imageUrl: 'https://store-images.s-microsoft.com/image/apps.123/forza',
				imageKind: 'tile',
				surface: 'play-preview',
				locale: 'de',
			},
		},
		globals: {
			enabled: false,
			locale: 'hi',
			toggleCombo: { code: 'F7', ctrl: true, alt: false, shift: false, meta: false },
			helpCombo: { code: 'F10', ctrl: false, alt: true, shift: false, meta: false },
		},
	});
}

describe('profilesToBundle export shape', () => {
	it('is marked padmonk-bundle at BUNDLE_VERSION', () => {
		const bundle = profilesToBundle(buildState());
		expect(bundle.kind).toBe('padmonk-bundle');
		expect(bundle.version).toBe(BUNDLE_VERSION);
		expect(bundle.version).toBe(2);
		expect(bundle.profiles).toHaveLength(3);
	});

	it('keeps hero imageKind valid in bundle v2', () => {
		const state = buildState();
		state.seenGames.C17GQF31D617.imageKind = 'hero';
		const roundTripped = bundleFromImport(profilesToBundle(state));
		expect(roundTripped.seenGames.C17GQF31D617.imageKind).toBe('hero');
	});

	it('display-encodes aim fields (clean UI integers, not raw constants)', () => {
		const state = buildState();
		const bundle = profilesToBundle(state);
		// FPS profile raw 0.0144 sensitivity -> 80% display, matching configToProfile.
		expect(bundle.profiles[0].sensitivity).toBe(80);
		expect(bundle.profiles[0].verticalScale).toBe(120);
		expect(bundle.profiles[0].smoothing).toBe(12);
		expect(bundle.profiles[0].aimMin).toBe(12);
		expect(bundle.profiles[0].aimCurve).toBe(25);
	});
});

describe('bundle round-trip — no loss', () => {
	it('profilesToBundle -> bundleFromImport preserves the whole store', () => {
		const before = buildState();
		const after = bundleFromImport(profilesToBundle(before));

		expect(after.profiles).toHaveLength(before.profiles.length);

		for (let i = 0; i < before.profiles.length; i++) {
			const b = before.profiles[i];
			const a = after.profiles[i];
			expect(a.name).toBe(b.name);
			expect(a.bindings).toEqual(b.bindings);
			expect(a.invertY).toBe(b.invertY);
			expect(a.lockPointerOnClick).toBe(b.lockPointerOnClick);
			expect(a.mouseLStickInput).toBe(b.mouseLStickInput);
			expect(a.mouseLStickMode).toBe(b.mouseLStickMode);
			// aim numerics survive display rounding within tolerance
			expect(a.sensitivity).toBeCloseTo(b.sensitivity, 3);
			expect(a.smoothing).toBeCloseTo(b.smoothing, 3);
			expect(a.aimMin).toBeCloseTo(b.aimMin, 3);
			expect(a.aimCurve).toBeCloseTo(b.aimCurve, 3);
		}

		// Globals preserved.
		expect(after.globals.enabled).toBe(before.globals.enabled);
		expect(after.globals.locale).toBe(before.globals.locale);
		expect(after.globals.toggleCombo).toEqual(before.globals.toggleCombo);
		expect(after.globals.helpCombo).toEqual(before.globals.helpCombo);

		// Defaults + full game registry preserved.
		expect(after.gameDefaults).toEqual(before.gameDefaults);
		expect(after.seenGames).toEqual(before.seenGames);
		expect(after.seenGames['9NCJSXWZTP88']).toMatchObject({
			imageKind: 'poster',
			surface: 'xbox-play',
			locale: 'en-US',
		});
		expect(after.seenGames.C17GQF31D617).toMatchObject({
			imageKind: 'tile',
			surface: 'play-preview',
			locale: 'de',
		});
		// globalDefaultProfileId preserved (or reconciled to a live id).
		expect(after.profiles.some((p) => p.id === after.globalDefaultProfileId)).toBe(true);
		expect(after.globalDefaultProfileId).toBe(before.globalDefaultProfileId);
	});
});

describe('bundleFromImport — marker gating', () => {
	it('migrates a legacy single-profile export into Default', () => {
		const single = configToProfile(DEFAULT_CONFIG);
		const state = bundleFromImport(single);
		expect(state.profiles).toHaveLength(1);
		expect(state.profiles[0].name).toBe('Default');
		expect(state.globalDefaultProfileId).toBe(state.profiles[0].id);
	});

	it('throws on {} and null', () => {
		expect(() => bundleFromImport({})).toThrow();
		expect(() => bundleFromImport(null)).toThrow();
	});

	it('throws on a bundle-shaped object without the marker', () => {
		expect(() => bundleFromImport({ profiles: [], globals: {} })).toThrow();
	});
});

describe('bundleFromImport — global-shortcut collisions', () => {
	it('migrates frozen v1 collisions by stripping bindings and mouse activation', () => {
		const imported = bundleFromImport(legacyV1Collisions);
		expect(imported.profiles[0].bindings).toEqual({ KeyW: { t: 'a', a: 1, v: -1 } });
		expect(imported.profiles[0].mouseLStickInput).toBeNull();
	});

	it('rejects native v2 unmodified binding and mouse-activation collisions, while allowing modified combos', () => {
		const modifiedOk = profilesToBundle(buildState());
		// buildState() uses Ctrl+F7 and Alt+F10, so bare F7/F10 binds do not collide.
		modifiedOk.profiles[0].bindings.F7 = { t: 'b', i: 0 };
		modifiedOk.profiles[0].mouseLStickInput = 'F10';
		expect(() => bundleFromImport(modifiedOk)).not.toThrow();

		const bindingCollision = profilesToBundle(buildState());
		bindingCollision.globals.toggleCombo = {
			code: 'F7',
			ctrl: false,
			alt: false,
			shift: false,
			meta: false,
		};
		bindingCollision.profiles[0].bindings.F7 = { t: 'b', i: 0 };
		expect(() => bundleFromImport(bindingCollision)).toThrow();

		const mouseCollision = profilesToBundle(buildState());
		mouseCollision.globals.helpCombo = {
			code: 'F10',
			ctrl: false,
			alt: false,
			shift: false,
			meta: false,
		};
		mouseCollision.profiles[0].mouseLStickInput = 'F10';
		expect(() => bundleFromImport(mouseCollision)).toThrow();
	});

	it('preserves showHud: false on bundle v2 round-trip and accepts legacy bundles without showHud', () => {
		const hidden = buildState();
		hidden.globals.showHud = false;
		const roundTripped = bundleFromImport(profilesToBundle(hidden));
		expect(roundTripped.globals.showHud).toBe(false);

		const legacyBundle = profilesToBundle(buildState());
		delete (legacyBundle.globals as { showHud?: boolean }).showHud;
		const imported = bundleFromImport(legacyBundle);
		expect(imported.globals.showHud).toBeUndefined();
	});
});

describe('bundleFromImport — destructive import validation', () => {
	it('rejects a marked-but-partial bundle before normalization can synthesize state', () => {
		expect(() => bundleFromImport({ kind: 'padmonk-bundle', version: 1 })).toThrow();
	});

	it('rejects junk profile records before they can replace storage', () => {
		expect(() =>
			bundleFromImport({
				kind: 'padmonk-bundle',
				version: 1,
				profiles: [{ name: '   ', sensitivity: 'nope' }, 42, null],
				globalDefaultProfileId: 'does-not-exist',
				gameDefaults: { GAME: 'dangling' },
			}),
		).toThrow();
	});

	it('rejects empty bindings in v2 bundles and v1 bundles whose only key collides with a global shortcut', () => {
		const v2Empty = profilesToBundle(buildState());
		v2Empty.profiles[0].bindings = {};
		expect(() => bundleFromImport(v2Empty)).toThrow();

		const v1OnlyColliding = {
			kind: 'padmonk-bundle',
			version: 1,
			profiles: [
				{
					id: 'p1',
					name: 'Minimal',
					bindings: { F8: { t: 'b', i: 0 } },
					sensitivity: 100,
					smoothing: 20,
					aimMin: 12,
					aimCurve: 75,
					invertY: false,
					lockPointerOnClick: true,
				},
			],
			globalDefaultProfileId: 'p1',
			gameDefaults: {},
			seenGames: {},
			globals: {
				enabled: true,
				locale: 'en',
				toggleCombo: { code: 'F8', ctrl: false, alt: false, shift: false, meta: false },
				helpCombo: { code: 'F9', ctrl: false, alt: false, shift: true, meta: false },
			},
		};
		expect(() => bundleFromImport(v1OnlyColliding)).toThrow();
	});
});
