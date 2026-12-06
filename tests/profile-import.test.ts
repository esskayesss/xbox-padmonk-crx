import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import {
	BUNDLE_VERSION,
	BundleImportError,
	PROFILE_VERSION,
	bundleFromImport,
	configToProfile,
	migrateV0ToV1,
	migrateV1ToV2,
	profileToConfig,
	profilesToBundle,
} from '../src/core/profile';
import {
	normalizeProfilesState,
	observeSeenGame,
	updateGlobals,
	updateProfile,
} from '../src/core/profiles';
import { importedDraftValues } from '../src/options/settings-profile-projection';
import legacyV1SeenGames from './fixtures/bundle-v1-seen-games.json';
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
		expect(wire.version).toBe(1);
		expect(wire.document.kind).toBe('padmonk-bundle');
		expect(migrateV1ToV2(wire.document).version).toBe(BUNDLE_VERSION);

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

	it('keeps game library untouched when single-profile export/import is saved', () => {
		const original = normalizeProfilesState({
			profiles: [{ id: 'fps', name: 'FPS' }],
			globalDefaultProfileId: 'fps',
			globals: { enabled: false, locale: 'de' },
			gameDefaults: { GAME1: 'fps' },
			seenGames: { GAME1: { name: 'Halo', slug: 'halo', lastSeen: 12 } },
		});
		const profile = configToProfile({ ...DEFAULT_CONFIG, sensitivity: 0.02 });
		expect(profile).not.toHaveProperty('seenGames');
		expect(profile).not.toHaveProperty('gameDefaults');

		const imported = importedDraftValues(profileToConfig(profile));
		const saved = updateProfile(updateGlobals(original, imported.globals), 'fps', imported.profile);
		expect(saved.seenGames).toEqual(original.seenGames);
		expect(saved.gameDefaults).toEqual(original.gameDefaults);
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

	it('requires every native v2 seen-game image URL to be a canonical Store URL', () => {
		const valid = bundleFixture();
		valid.seenGames.GAME1.imageUrl = 'https://store-images.s-microsoft.com/image/apps.123/halo';
		expect(() => bundleFromImport(valid)).not.toThrow();

		const unsafeWithoutKind = {
			...valid,
			seenGames: {
				GAME1: { ...valid.seenGames.GAME1, imageUrl: 'https://cdn.example.com/halo.png' },
			},
		};
		expectInvalid(unsafeWithoutKind);

		const unsafeWithKind = {
			...valid,
			seenGames: {
				GAME1: {
					...valid.seenGames.GAME1,
					imageUrl: 'https://cdn.example.com/halo.png',
					imageKind: 'poster' as const,
				},
			},
		};
		expectInvalid(unsafeWithKind);
	});

	it('accepts native v2 aim display boundaries and rejects invalid display values', () => {
		const valid = bundleFixture();
		valid.profiles[0] = {
			...valid.profiles[0],
			sensitivity: 10,
			smoothing: 95,
			aimMin: 0,
			aimCurve: 75,
		};
		expect(() => bundleFromImport(valid)).not.toThrow();

		for (const profile of [
			{ ...valid.profiles[0], sensitivity: 9 },
			{ ...valid.profiles[0], sensitivity: 501 },
			{ ...valid.profiles[0], verticalScale: 24 },
			{ ...valid.profiles[0], verticalScale: 251 },
			{ ...valid.profiles[0], smoothing: 12.5 },
			{ ...valid.profiles[0], aimMin: 51 },
			{ ...valid.profiles[0], aimCurve: -101 },
		]) {
			expectInvalid({ ...valid, profiles: [profile] });
		}
	});

	it('migrates out-of-range v1 aim display values instead of rejecting them', () => {
		const legacy = { ...bundleFixture(), version: 1 };
		legacy.profiles[0].sensitivity = 999;
		expect(bundleFromImport(legacy).profiles[0].sensitivity).toBeCloseTo(0.09, 5);
	});

	it('migrates legacy unsafe imageUrl without imageKind and drops art on final decode', () => {
		const bundle = {
			...bundleFixture(),
			version: 1,
			seenGames: {
				GAME1: {
					name: 'Halo',
					slug: 'halo',
					lastSeen: 12,
					imageUrl: 'https://cdn.example.com/x.png',
				},
			},
		};
		const state = bundleFromImport(bundle);
		expect(state.seenGames.GAME1).toEqual({
			name: 'Halo',
			slug: 'halo',
			lastSeen: 12,
		});
	});

	it('migrates v1 fixture to v2 while preserving profiles, globals, defaults, and cover-only games', () => {
		const wire = migrateV1ToV2(legacyV1SeenGames);
		expect(wire.version).toBe(BUNDLE_VERSION);
		expect(wire.document).toMatchObject({
			version: BUNDLE_VERSION,
			globals: legacyV1SeenGames.globals,
			globalDefaultProfileId: 'legacy',
			gameDefaults: { 'GAME-OLD': 'legacy' },
			seenGames: legacyV1SeenGames.seenGames,
		});

		const imported = bundleFromImport(legacyV1SeenGames);
		expect(imported.profiles.map((profile) => profile.id)).toEqual(['legacy']);
		expect(imported.globals).toEqual(legacyV1SeenGames.globals);
		expect(imported.globalDefaultProfileId).toBe('legacy');
		expect(imported.gameDefaults).toEqual({ 'GAME-OLD': 'legacy' });
		expect(imported.seenGames['GAME-OLD']).toEqual(legacyV1SeenGames.seenGames['GAME-OLD']);
	});

	it('rejects future v3 bundle versions without laundering through v0', () => {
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
			{
				...valid,
				seenGames: {
					GAME1: {
						name: 'Halo',
						slug: 'halo',
						lastSeen: 1,
						imageUrl: 'https://store-images.s-microsoft.com/image/apps.123/halo',
						imageKind: 'cover',
					},
				},
			},

			{
				...valid,
				seenGames: {
					GAME1: { name: 'Halo', slug: 'halo', lastSeen: 1, locale: 'not-real' },
				},
			},
		];
		for (const document of corrupt) expectInvalid(document);
	});
});
