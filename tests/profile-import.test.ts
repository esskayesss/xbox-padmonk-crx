import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import {
	BUNDLE_VERSION,
	BundleImportError,
	PROFILE_VERSION,
	bundleFromImport,
	configToProfile,
	migrateV0ToV1,
	profileToConfig,
	profilesToBundle,
} from '../src/core/profile';
import { normalizeProfilesState, observeSeenGame } from '../src/core/profiles';
import historicalV2WithToggleKey from './fixtures/profile-v2-with-toggle-key.json';

function bundleFixture() {
	return profilesToBundle(
		normalizeProfilesState({
			profiles: [
				{
					id: 'fps',
					name: 'FPS',
					bindings: { KeyW: { t: 'a', a: 1, v: -1 } },
					sensitivity: 0.02,
					smoothing: 0.2,
					aimMin: 0.15,
					aimCurve: 0.8,
					invertY: true,
					lockPointerOnClick: false,
					createdAt: 10,
					updatedAt: 11,
				},
			],
			globalDefaultProfileId: 'fps',
			gameDefaults: { GAME1: 'fps' },
			seenGames: { GAME1: { name: 'Halo', slug: 'halo', lastSeen: 12 } },
			globals: {
				enabled: false,
				locale: 'de',
				toggleCombo: { code: 'F7', ctrl: true, alt: false, shift: false, meta: false },
				helpCombo: { code: 'F6', ctrl: false, alt: true, shift: false, meta: false },
			},
		}),
	);
}

function expectInvalid(value: unknown): void {
	expect(() => bundleFromImport(value)).toThrow(BundleImportError);
}

describe('profiles bundle import migrations', () => {
	it('migrates recognizable unversioned v0 config through explicit wire envelope', () => {
		const flat = {
			...DEFAULT_CONFIG,
			enabled: false,
			locale: 'de',
			sensitivity: 0.02,
			bindings: { KeyW: { t: 'a' as const, a: 1 as const, v: -1 as const } },
		};
		const wire = migrateV0ToV1(flat);
		expect(wire.version).toBe(BUNDLE_VERSION);
		expect(wire.document.kind).toBe('padmonk-bundle');

		const state = bundleFromImport(flat);
		expect(state.profiles[0].name).toBe('Default');
		expect(state.profiles[0].bindings).toEqual(flat.bindings);
		expect(state.profiles[0].sensitivity).toBeCloseTo(flat.sensitivity, 4);
		expect(state.globals).toMatchObject({ enabled: false, locale: 'de' });
	});

	it('accepts only exact current single-profile version and decodes it before v0 migration', () => {
		const exported = configToProfile({ ...DEFAULT_CONFIG, sensitivity: 0.02, invertY: true });
		expect(exported.version).toBe(PROFILE_VERSION);
		expect(profileToConfig(exported).sensitivity).toBeCloseTo(0.02, 4);
		expect(profileToConfig(exported).invertY).toBe(true);
		const imported = bundleFromImport(exported).profiles[0];
		expect(imported.name).toBe('Default');
		expect(imported.sensitivity).toBeCloseTo(0.02, 4);
		expect(imported.invertY).toBe(true);

		const future = { ...exported, version: PROFILE_VERSION + 1 };
		expect(() => profileToConfig(future)).toThrow(BundleImportError);
		try {
			bundleFromImport(future);
			expect.unreachable('future single profile must reject');
		} catch (error) {
			expect((error as BundleImportError).code).toBe('newer-version');
		}
	});

	it('accepts frozen exact v2 profile, lets toggleCombo win, and discards obsolete toggleKey', () => {
		const config = profileToConfig(historicalV2WithToggleKey);
		expect(historicalV2WithToggleKey.toggleKey).toBe('F10');
		expect(config.toggleCombo.code).toBe('F8');
		expect(config.bindings).toEqual({ KeyW: { t: 'a', a: 1, v: -1 } });
		expect(bundleFromImport(historicalV2WithToggleKey).profiles[0].bindings).toEqual(
			config.bindings,
		);
	});

	it('does not treat version presence as v0 evidence', () => {
		for (const document of [
			{ version: 2 },
			{ version: 999 },
			{ enabled: 'invalid' },
			{ bindings: null },
			[],
		]) {
			expectInvalid(document);
		}
	});

	it('round-trips valid current bundle without exporting revision authority', () => {
		const bundle = bundleFixture();
		expect(bundle).not.toHaveProperty('revision');
		expect(bundleFromImport(bundle).revision).toBe(0);
		expect(profilesToBundle(bundleFromImport(bundle))).toEqual(bundle);
	});

	it('round-trips a touch-only seen game with canonical empty metadata', () => {
		const state = observeSeenGame(normalizeProfilesState(undefined), 'TOUCH-ONLY', {
			touchLastSeen: true,
		});
		expect(state.seenGames['TOUCH-ONLY']).toMatchObject({ name: '', slug: '' });
		expect(bundleFromImport(profilesToBundle(state)).seenGames).toEqual(state.seenGames);
	});

	it('rejects future bundle versions without laundering through v0', () => {
		try {
			bundleFromImport({ ...bundleFixture(), version: BUNDLE_VERSION + 1 });
			expect.unreachable('future bundle must reject');
		} catch (error) {
			expect((error as BundleImportError).code).toBe('newer-version');
		}
	});

	it('rejects structural corruption instead of normalizing destructive import', () => {
		const valid = bundleFixture();
		const corrupt = [
			{ ...valid, profiles: [] },
			{ ...valid, profiles: {} },
			{ ...valid, profiles: [{ ...valid.profiles[0], id: '' }] },
			{ ...valid, profiles: [{ ...valid.profiles[0], bindings: [] }] },
			{
				...valid,
				profiles: [{ ...valid.profiles[0], bindings: { '': { t: 'b', i: 0 } } }],
			},
			{
				...valid,
				profiles: [{ ...valid.profiles[0], bindings: { KeyW: { t: 'b', i: 17 } } }],
			},
			{
				...valid,
				profiles: [{ ...valid.profiles[0], bindings: { KeyW: { t: 'a', a: 2, v: 1 } } }],
			},
			{ ...valid, globals: { ...valid.globals, locale: 'xx' } },
			{
				...valid,
				globals: {
					...valid.globals,
					toggleCombo: { code: '', ctrl: false, alt: false, shift: false, meta: false },
				},
			},
			{ ...valid, gameDefaults: [] },
			{ ...valid, gameDefaults: { GAME1: 'missing' } },
			{ ...valid, seenGames: { GAME1: { name: 42, slug: 'halo', lastSeen: 1 } } },
			{ ...valid, seenGames: { GAME1: { name: 'Halo', slug: 'halo', lastSeen: Infinity } } },
		];
		for (const document of corrupt) expectInvalid(document);
	});
});
