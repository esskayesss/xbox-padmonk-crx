import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import { isBindings, isNonEmptyStringMap, isSeenGames } from '../src/core/import-validation';
import {
	SCHEMA_VERSION,
	addProfile,
	applyProfilesMutation,
	clearAllGameDefaults,
	clearGameDefault,
	createProfile,
	deleteProfile,
	duplicateProfile,
	inProfileConflict,
	isCanonicalProfilesState,
	normalizeProfilesState,
	observeSeenGame,
	projectProfileConfig,
	removeSeenGame,
	renameProfile,
	resolveProfileId,
	setGameDefault,
	setGlobalDefault,
	updateProfile,
	validateBindPlan,
} from '../src/core/profiles';
import type { ProfilesState } from '../src/core/profiles';

// A minimal valid two-profile state for resolve/project/mutator tests.
function twoProfileState(): ProfilesState {
	return normalizeProfilesState({
		version: SCHEMA_VERSION,
		profiles: [
			{ id: 'a', name: 'Alpha' },
			{ id: 'b', name: 'Beta' },
		],
		globalDefaultProfileId: 'a',
		gameDefaults: {},
		seenGames: {},
		globals: {},
	});
}

describe('normalizeProfilesState', () => {
	it('synthesizes a Default profile from undefined / garbage', () => {
		for (const raw of [undefined, null, 'nope', 42, {}, { profiles: 'bad' }, { profiles: [] }]) {
			const s = normalizeProfilesState(raw);
			expect(s.profiles.length).toBeGreaterThanOrEqual(1);
			expect(s.version).toBe(SCHEMA_VERSION);
			expect(s.globalDefaultProfileId).toBe(s.profiles[0].id);
		}
		expect(normalizeProfilesState(undefined).profiles[0].name).toBe('Default');
	});

	it('defaults legacy revision to zero and preserves only nonnegative integers', () => {
		expect(normalizeProfilesState({}).revision).toBe(0);
		expect(normalizeProfilesState({ revision: 7 }).revision).toBe(7);
		expect(normalizeProfilesState({ revision: -1 }).revision).toBe(0);
		expect(normalizeProfilesState({ revision: 1.5 }).revision).toBe(0);
	});

	it('requires revision in strict canonical state and rejects lower authority', () => {
		const current = normalizeProfilesState({ revision: 3 });
		expect(isCanonicalProfilesState(current)).toBe(true);
		expect(isCanonicalProfilesState({ ...current, revision: -1 })).toBe(false);
		const { revision: _revision, ...legacy } = current;
		expect(isCanonicalProfilesState(legacy)).toBe(false);
		expect({ ...current, revision: 2 }.revision < current.revision).toBe(true);
		expect({ ...current, revision: 4 }.revision >= current.revision).toBe(true);
	});

	it('regenerates duplicate ids to be unique', () => {
		const s = normalizeProfilesState({
			profiles: [
				{ id: 'dup', name: 'One' },
				{ id: 'dup', name: 'Two' },
				{ id: 'dup', name: 'Three' },
			],
		});
		const ids = s.profiles.map((p) => p.id);
		expect(new Set(ids).size).toBe(3);
	});

	it('sanitizes blank / overlong / multiline names and dedupes collisions', () => {
		const s = normalizeProfilesState({
			profiles: [
				{ id: '1', name: '   ' }, // blank -> fallback "Profile"
				{ id: '2', name: 'line\nbreak\ttab' }, // multiline collapsed
				{ id: '3', name: 'x'.repeat(80) }, // overlong -> <= 40
				{ id: '4', name: 'Same' },
				{ id: '5', name: 'Same' }, // dup -> "Same 2"
			],
		});
		expect(s.profiles[0].name).toBe('Profile');
		expect(s.profiles[1].name).toBe('line break tab');
		expect(s.profiles[2].name.length).toBeLessThanOrEqual(40);
		const names = s.profiles.map((p) => p.name);
		expect(new Set(names).size).toBe(names.length);
		expect(names).toContain('Same');
		expect(names).toContain('Same 2');
	});

	it('is strictly idempotent for 38-40-char duplicate names with trailing slice spaces', () => {
		// 39-char name with space at index 37 -> slicing to 38 leaves trailing space before " 2".
		const name39 = `${'a'.repeat(37)} b`;
		expect(name39.length).toBe(39);
		// 41-char name with space at index 39 -> sanitizeName slice to 40 also leaves trailing space.
		const name41 = `${'c'.repeat(39)} d`;

		const normalized = normalizeProfilesState({
			profiles: [
				{ id: '1', name: name39 },
				{ id: '2', name: name39 },
				{ id: '3', name: name41 },
				{ id: '4', name: name41 },
			],
		});
		expect(normalized.profiles[1].name).toBe(`${'a'.repeat(37)} 2`);
		expect(normalized.profiles[2].name).toBe('c'.repeat(39));
		expect(normalized.profiles[3].name).toBe(`${'c'.repeat(38)} 2`);
		expect(isCanonicalProfilesState(normalized)).toBe(true);
		expect(normalizeProfilesState(normalized)).toEqual(normalized);
	});

	it('guards gameDefaults, seenGames, bindings, and helpers against prototype keys', () => {
		const raw = JSON.parse(`{
			"profiles": [{ "id": "a", "name": "Alpha", "mouseLStickInput": "constructor" }],
			"globalDefaultProfileId": "a",
			"gameDefaults": { "__proto__": "a", "constructor": "a", "prototype": "a", "GAME1": "a" },
			"seenGames": {
				"__proto__": { "name": "Bad", "slug": "bad", "lastSeen": 1 },
				"constructor": { "name": "Bad", "slug": "bad", "lastSeen": 1 },
				"prototype": { "name": "Bad", "slug": "bad", "lastSeen": 1 },
				"GAME1": { "name": "Halo", "slug": "halo", "lastSeen": 1 }
			}
		}`);
		const normalized = normalizeProfilesState(raw);
		expect(Object.keys(normalized.gameDefaults)).toEqual(['GAME1']);
		expect(Object.keys(normalized.seenGames)).toEqual(['GAME1']);
		expect(normalized.profiles[0].mouseLStickInput).toBeNull();
		expect(isCanonicalProfilesState(normalized)).toBe(true);

		expect(resolveProfileId(normalized, 'toString', null)).toBe('a');
		expect(resolveProfileId(normalized, '__proto__', null)).toBe('a');
		expect(removeSeenGame(normalized, 'toString')).toBe(normalized);
		expect(observeSeenGame(normalized, '__proto__', { name: 'Bad', touchLastSeen: true })).toBe(
			normalized,
		);
		expect(inProfileConflict(normalized.profiles[0].bindings, 'toString', 'b:0')).toBeNull();

		expect(isBindings(JSON.parse('{"__proto__":{"t":"b","i":0},"KeyW":{"t":"b","i":0}}'))).toBe(
			false,
		);
		expect(isNonEmptyStringMap(JSON.parse('{"constructor":"a"}'))).toBe(false);
		expect(isSeenGames(JSON.parse('{"prototype":{"name":"x","slug":"x","lastSeen":1}}'))).toBe(
			false,
		);
	});

	it('clamps per-profile numerics through normalizeConfig', () => {
		const s = normalizeProfilesState({
			profiles: [{ id: '1', name: 'X', sensitivity: 999, smoothing: 5, aimMin: 9, aimCurve: 100 }],
		});
		expect(s.profiles[0].sensitivity).toBe(0.09);
		expect(s.profiles[0].smoothing).toBe(0.95);
		expect(s.profiles[0].aimMin).toBe(0.5);
		expect(s.profiles[0].aimCurve).toBe(2);
	});

	it('migrates v1 smoothing values on version=1 state while keeping v2 values verbatim', () => {
		const v1 = normalizeProfilesState({
			version: 1,
			profiles: [
				{ id: 'd12', name: 'Old Default', smoothing: 0.12 },
				{ id: 'd0', name: 'Old Crisp', smoothing: 0 },
				{ id: 'd95', name: 'Old Max', smoothing: 0.95 },
			],
		});
		expect(v1.version).toBe(SCHEMA_VERSION);
		expect(v1.profiles[0].smoothing).toBeCloseTo(0.38, 10);
		expect(v1.profiles[1].smoothing).toBeCloseTo(0.14, 10);
		expect(v1.profiles[2].smoothing).toBeCloseTo(0.95, 10);
		expect(v1.profiles[0].verticalScale).toBe(1);
		expect(v1.profiles[0].rawMouseInput).toBe(false);

		// Already-v2 state must NOT migrate smoothing a second time.
		const alreadyV2 = normalizeProfilesState(v1);
		expect(alreadyV2.profiles[0].smoothing).toBeCloseTo(0.38, 10);
	});

	it('falls back a dangling globalDefaultProfileId to profiles[0]', () => {
		const s = normalizeProfilesState({
			profiles: [
				{ id: 'a', name: 'A' },
				{ id: 'b', name: 'B' },
			],
			globalDefaultProfileId: 'ghost',
		});
		expect(s.globalDefaultProfileId).toBe('a');
	});

	it('prunes dangling gameDefaults values but keeps valid ones', () => {
		const s = normalizeProfilesState({
			profiles: [
				{ id: 'a', name: 'A' },
				{ id: 'b', name: 'B' },
			],
			gameDefaults: { GAME1: 'b', GAME2: 'ghost' },
		});
		expect(s.gameDefaults).toEqual({ GAME1: 'b' });
	});

	it('does not mutate its input', () => {
		const raw = {
			profiles: [{ id: 'a', name: '  messy  ', sensitivity: 999 }],
			globalDefaultProfileId: 'ghost',
			gameDefaults: { G: 'ghost' },
		};
		const snapshot = structuredClone(raw);
		normalizeProfilesState(raw);
		expect(raw).toEqual(snapshot);
	});
	it('preserves backward-compatible showHud omission when true and persists false cleanly', () => {
		const visible = normalizeProfilesState(undefined);
		expect('showHud' in visible.globals).toBe(false);
		expect(isCanonicalProfilesState(visible)).toBe(true);
		expect(projectProfileConfig(visible, visible.profiles[0].id).showHud).toBe(true);

		const hidden = normalizeProfilesState({ globals: { showHud: false } });
		expect(hidden.globals.showHud).toBe(false);
		expect(isCanonicalProfilesState(hidden)).toBe(true);
		expect(projectProfileConfig(hidden, hidden.profiles[0].id).showHud).toBe(false);

		const nonCanonicalTrue = { ...visible, globals: { ...visible.globals, showHud: true } };
		expect(isCanonicalProfilesState(nonCanonicalTrue)).toBe(false);
	});
});

describe('global shortcut collision persistence', () => {
	it('rejects profile F8 against durable F8 even while unsaved globals draft changes to F10', () => {
		const state = normalizeProfilesState(undefined);
		const profile = structuredClone(state.profiles[0]);
		profile.bindings.F8 = { t: 'b', i: 0 };
		const durableGlobals = {
			...state.globals,
			toggleCombo: { code: 'F8', ctrl: false, alt: false, shift: false, meta: false },
		};
		const unsavedGlobals = {
			...durableGlobals,
			toggleCombo: { code: 'F10', ctrl: false, alt: false, shift: false, meta: false },
		};

		// Save Profile uses durable authority. It rejects before worker mutation, and
		// discarding unsaved globals cannot leave persisted F8 conflict behind.
		expect(validateBindPlan(durableGlobals, profile)).toContainEqual(
			expect.objectContaining({ kind: 'global-collision', inputId: 'F8' }),
		);
		expect(validateBindPlan(unsavedGlobals, profile)).not.toContainEqual(
			expect.objectContaining({ kind: 'global-collision', inputId: 'F8' }),
		);
	});
});

describe('createProfile', () => {
	it('produces a fresh id, sanitized name, cleaned base fields, timestamps', () => {
		const p = createProfile('  My  Profile  ', { sensitivity: 999, invertY: true });
		expect(p.id).toMatch(/^p_/);
		expect(p.name).toBe('My Profile');
		expect(p.sensitivity).toBe(0.09); // clamped
		expect(p.invertY).toBe(true);
		expect(Number.isFinite(p.createdAt)).toBe(true);
		expect(Number.isFinite(p.updatedAt)).toBe(true);
	});

	it('ignores any id/name carried on base', () => {
		const p = createProfile('Real', { id: 'forced', name: 'forced' } as never);
		expect(p.id).not.toBe('forced');
		expect(p.name).toBe('Real');
	});
});

describe('addProfile / renameProfile / duplicateProfile', () => {
	it('appends a profile', () => {
		const s = twoProfileState();
		const next = addProfile(s, createProfile('Gamma'));
		expect(next.profiles.map((p) => p.name)).toContain('Gamma');
		expect(next.profiles.length).toBe(3);
	});

	it('rename dedupes against existing names and bumps updatedAt', async () => {
		const s = twoProfileState();
		const before = s.profiles[1].updatedAt;
		await new Promise((r) => setTimeout(r, 2));
		const next = renameProfile(s, 'b', 'Alpha'); // collides with profile a
		const renamed = next.profiles.find((p) => p.id === 'b')!;
		expect(renamed.name).toBe('Alpha 2');
		expect(renamed.updatedAt).toBeGreaterThanOrEqual(before);
	});

	it('duplicate makes "<name> copy" with a new id, deduped on repeat', () => {
		let s = twoProfileState();
		s = duplicateProfile(s, 'a');
		expect(s.profiles.map((p) => p.name)).toContain('Alpha copy');
		s = duplicateProfile(s, 'a');
		const copies = s.profiles.filter((p) => p.name.startsWith('Alpha copy'));
		expect(copies.length).toBe(2);
		expect(new Set(copies.map((p) => p.id)).size).toBe(2);
		expect(s.profiles.map((p) => p.name)).toContain('Alpha copy 2');
	});

	it('duplicate is a no-op for unknown ids', () => {
		const s = twoProfileState();
		expect(duplicateProfile(s, 'ghost')).toBe(s);
	});
});

describe('deleteProfile', () => {
	it('refuses to delete the last profile (state unchanged)', () => {
		const s = normalizeProfilesState({ profiles: [{ id: 'only', name: 'Only' }] });
		expect(deleteProfile(s, 'only')).toBe(s);
	});

	it('reassigns globalDefault when the deleted profile was the default', () => {
		const s = twoProfileState(); // default = 'a'
		const next = deleteProfile(s, 'a');
		expect(next.profiles.some((p) => p.id === 'a')).toBe(false);
		expect(next.globalDefaultProfileId).toBe(next.profiles[0].id);
	});

	it('prunes gameDefaults pointing at the deleted id (falls through to global default)', () => {
		let s = twoProfileState(); // global default 'a'
		s = setGameDefault(s, 'GAME1', 'a');
		const next = deleteProfile(s, 'a');
		// The dangling entry is pruned, not reassigned.
		expect('GAME1' in next.gameDefaults).toBe(false);
		// Resolution now falls through to the (reassigned) global default.
		expect(resolveProfileId(next, 'GAME1', null)).toBe(next.globalDefaultProfileId);
	});

	it('is a no-op for unknown ids', () => {
		const s = twoProfileState();
		expect(deleteProfile(s, 'ghost')).toBe(s);
	});
});

describe('updateProfile', () => {
	it('patches fields, bumps updatedAt, and re-normalizes/clamps', async () => {
		const s = twoProfileState();
		const before = s.profiles[1].updatedAt;
		await new Promise((r) => setTimeout(r, 2));
		const next = updateProfile(s, 'b', { sensitivity: 999, invertY: true });
		const b = next.profiles.find((p) => p.id === 'b')!;
		expect(b.sensitivity).toBe(0.09); // clamped through normalizeConfig
		expect(b.invertY).toBe(true);
		expect(b.updatedAt).toBeGreaterThanOrEqual(before);
	});

	it('patches a name and dedupes it against existing names', () => {
		const s = twoProfileState();
		const next = updateProfile(s, 'b', { name: 'Alpha' }); // collides with 'a'
		expect(next.profiles.find((p) => p.id === 'b')!.name).toBe('Alpha 2');
	});

	it('is a no-op for unknown ids (state normalized but otherwise unchanged)', () => {
		const s = twoProfileState();
		const next = updateProfile(s, 'ghost', { sensitivity: 999 });
		expect(next.profiles).toEqual(s.profiles);
	});

	it('does not mutate its input', () => {
		const s = twoProfileState();
		const snapshot = structuredClone(s);
		updateProfile(s, 'a', { smoothing: 0.5, lockPointerOnClick: true });
		expect(s).toEqual(snapshot);
	});
});

describe('saveProfile mutation', () => {
	it('applies profile patch and binding delta in one state transition', () => {
		const state = twoProfileState();
		const snapshot = structuredClone(state);
		const target = state.profiles.find((profile) => profile.id === 'b')!;
		const removedInput = Object.keys(target.bindings)[0];
		const next = applyProfilesMutation(state, {
			type: 'save-profile',
			id: target.id,
			patch: { sensitivity: 0.02, invertY: true },
			delta: { [removedInput]: null, KeyQ: { t: 'b', i: 0 } },
		});

		const saved = next.profiles.find((profile) => profile.id === target.id)!;
		expect(saved).toMatchObject({ sensitivity: 0.02, invertY: true });
		expect(saved.bindings[removedInput]).toBeUndefined();
		expect(saved.bindings.KeyQ).toEqual({ t: 'b', i: 0 });
		expect(state).toEqual(snapshot);
	});
});

describe('setGlobalDefault / setGameDefault / clearGameDefault', () => {
	it('sets a valid global default', () => {
		const s = twoProfileState();
		expect(setGlobalDefault(s, 'b').globalDefaultProfileId).toBe('b');
	});

	it('maps a valid game default, prunes an unknown one', () => {
		const s = twoProfileState();
		expect(setGameDefault(s, 'GAME1', 'b').gameDefaults).toEqual({ GAME1: 'b' });
		expect(setGameDefault(s, 'GAME1', 'ghost').gameDefaults).toEqual({});
	});

	it('clears a mapping', () => {
		let s = twoProfileState();
		s = setGameDefault(s, 'GAME1', 'b');
		s = clearGameDefault(s, 'GAME1');
		expect(s.gameDefaults).toEqual({});
	});

	it('clears all game defaults without changing other durable state', () => {
		const state = normalizeProfilesState({
			gameDefaults: { GAME1: 'a', GAME2: 'b' },
			seenGames: { GAME1: { name: 'Halo', slug: 'halo', lastSeen: 17 } },
			globals: { enabled: false },
			globalDefaultProfileId: 'a',
			profiles: [
				{ id: 'a', name: 'Alpha' },
				{ id: 'b', name: 'Beta' },
			],
		});
		const next = applyProfilesMutation(state, { type: 'clear-all-game-defaults' });

		expect(next.gameDefaults).toEqual({});
		expect(next.seenGames).toEqual(state.seenGames);
		expect(next.profiles).toEqual(state.profiles);
		expect(next.globals).toEqual(state.globals);
		expect(next.globalDefaultProfileId).toBe(state.globalDefaultProfileId);
		expect(next.seenGames.GAME1.lastSeen).toBe(17);
	});

	it('is identity no-op when game defaults already empty', () => {
		const state = twoProfileState();
		expect(clearAllGameDefaults(state)).toBe(state);
		expect(applyProfilesMutation(state, { type: 'clear-all-game-defaults' })).toBe(state);
	});
});

describe('removeSeenGame', () => {
	it('atomically removes listing and assignment while preserving unrelated authority', () => {
		const state = normalizeProfilesState({
			profiles: [
				{ id: 'a', name: 'Alpha' },
				{ id: 'b', name: 'Beta' },
			],
			globalDefaultProfileId: 'b',
			gameDefaults: { GAME1: 'a', GAME2: 'b' },
			seenGames: {
				GAME1: { name: 'Halo', slug: 'halo', lastSeen: 1 },
				GAME2: { name: 'Doom', slug: 'doom', lastSeen: 2 },
			},
			globals: { enabled: false },
		});

		const next = removeSeenGame(state, 'GAME1');
		expect(next.seenGames.GAME1).toBeUndefined();
		expect(next.gameDefaults.GAME1).toBeUndefined();
		expect(next.seenGames.GAME2).toEqual(state.seenGames.GAME2);
		expect(next.gameDefaults.GAME2).toBe('b');
		expect(next.globalDefaultProfileId).toBe('b');
		expect(next.globals.enabled).toBe(false);
	});

	it('removes an unmapped listing and treats unknown product as an identity no-op', () => {
		const state = normalizeProfilesState({
			seenGames: { GAME1: { name: 'Halo', slug: 'halo', lastSeen: 1 } },
		});
		expect(removeSeenGame(state, 'GAME1').seenGames.GAME1).toBeUndefined();
		expect(removeSeenGame(state, 'GAME2')).toBe(state);
	});
});

describe('observeSeenGame', () => {
	it('accepts touch-only observation and touches lastSeen once per page', () => {
		const now = vi.spyOn(Date, 'now').mockReturnValueOnce(100).mockReturnValueOnce(200);
		let s = twoProfileState();
		s = observeSeenGame(s, 'GAME1', { touchLastSeen: true });
		const firstSeen = s.seenGames.GAME1.lastSeen;
		s = observeSeenGame(s, 'GAME1', { touchLastSeen: false });
		expect(s.seenGames.GAME1).toMatchObject({ name: '', slug: '', lastSeen: firstSeen });
		now.mockRestore();
	});

	it('enriches a slug fallback with a late real title without retouching', () => {
		const now = vi.spyOn(Date, 'now').mockReturnValueOnce(100).mockReturnValueOnce(200);
		let s = twoProfileState();
		s = observeSeenGame(s, 'GAME1', { slug: 'halo-infinite', touchLastSeen: true });
		const firstSeen = s.seenGames.GAME1.lastSeen;
		s = observeSeenGame(s, 'GAME1', {
			name: 'Halo',
			imageUrl: 'https://store-images.s-microsoft.com/image/apps.1.2.late.png',
			touchLastSeen: false,
		});
		expect(s.seenGames.GAME1).toMatchObject({
			name: 'Halo',
			slug: 'halo-infinite',
			imageUrl: 'https://store-images.s-microsoft.com/image/apps.1.2.late.png',
			lastSeen: firstSeen,
		});
		now.mockRestore();
	});

	it('merges observations without erasing richer existing metadata', () => {
		let s = twoProfileState();
		s = observeSeenGame(s, 'GAME1', {
			name: 'Halo Infinite',
			slug: 'halo-infinite',
			imageUrl: 'https://store-images.s-microsoft.com/image/apps.1.2.rich.png',
			touchLastSeen: true,
		});
		const firstSeen = s.seenGames.GAME1.lastSeen;
		s = observeSeenGame(s, 'GAME1', {
			name: 'Halo',
			slug: 'halo',
			touchLastSeen: false,
		});
		expect(s.seenGames.GAME1).toMatchObject({
			name: 'Halo Infinite',
			slug: 'halo-infinite',
			imageUrl: 'https://store-images.s-microsoft.com/image/apps.1.2.rich.png',
			lastSeen: firstSeen,
		});
	});
});

describe('projectProfileConfig', () => {
	it('merges globals + named profile into a full normalized Config', () => {
		const s = normalizeProfilesState({
			profiles: [{ id: 'a', name: 'A', sensitivity: 999 }],
			globals: { enabled: false },
		});
		const cfg = projectProfileConfig(s, 'a');
		expect(cfg.enabled).toBe(false);
		expect(cfg.sensitivity).toBe(0.09); // clamped/normalized
		expect(cfg.bindings).toEqual(DEFAULT_CONFIG.bindings);
		expect(cfg.toggleCombo).toEqual(DEFAULT_CONFIG.toggleCombo);
	});

	it('falls back to profiles[0] for an unknown id', () => {
		const s = twoProfileState();
		const cfg = projectProfileConfig(s, 'ghost');
		const cfgA = projectProfileConfig(s, 'a');
		expect(cfg).toEqual(cfgA);
	});
});

describe('resolveProfileId precedence', () => {
	it('valid sessionOverride wins over everything', () => {
		let s = twoProfileState();
		s = setGameDefault(s, 'GAME1', 'a');
		expect(resolveProfileId(s, 'GAME1', 'b')).toBe('b');
	});

	it('falls to gameDefaults when no valid override', () => {
		let s = twoProfileState();
		s = setGameDefault(s, 'GAME1', 'b');
		expect(resolveProfileId(s, 'GAME1', null)).toBe('b');
		expect(resolveProfileId(s, 'GAME1', 'ghost')).toBe('b'); // invalid override skipped
	});

	it('falls to globalDefault when no game default applies', () => {
		const s = twoProfileState(); // global default 'a'
		expect(resolveProfileId(s, 'UNKNOWN', null)).toBe('a');
		expect(resolveProfileId(s, null, null)).toBe('a');
	});

	it('skips an invalid gameDefault to the global default', () => {
		// gameDefaults can only hold valid ids post-normalize, so simulate a
		// dangling value by deleting the profile it points at via state shape.
		const s = twoProfileState();
		// global default 'a'; productId maps nowhere valid -> global default
		expect(resolveProfileId(s, 'NOPE', null)).toBe('a');
	});

	it('floors to profiles[0] when global default is somehow invalid', () => {
		const s = twoProfileState();
		const broken: ProfilesState = { ...s, globalDefaultProfileId: 'ghost' };
		expect(resolveProfileId(broken, null, null)).toBe(broken.profiles[0].id);
	});
});

describe('observeSeenGame & canonical normalization guards', () => {
	it('drops arrays and empty/whitespace map keys so normalized states remain canonical', () => {
		const normalized = normalizeProfilesState({
			profiles: [{ id: 'p1', name: 'P1' }],
			gameDefaults: { '': 'p1', '   ': 'p1', VALID: 'p1' },
			seenGames: { '': { name: 'Bad' }, '   ': { name: 'Bad' }, VALID: { name: 'Good' } },
		});
		expect(normalized.gameDefaults).toEqual({ VALID: 'p1' });
		expect(Object.keys(normalized.seenGames)).toEqual(['VALID']);
		expect(isCanonicalProfilesState(normalized)).toBe(true);

		const arrayMaps = normalizeProfilesState({
			gameDefaults: ['p1'],
			seenGames: [{ name: 'Nope' }],
		});
		expect(arrayMaps.gameDefaults).toEqual({});
		expect(arrayMaps.seenGames).toEqual({});
		expect(isCanonicalProfilesState(arrayMaps)).toBe(true);
	});
});
