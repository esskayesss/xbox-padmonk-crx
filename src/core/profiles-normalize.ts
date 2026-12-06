// ProfilesState normalization, canonical validation, projection, and resolution.
//
// Store invariants (always true of a normalized ProfilesState):
//   - `profiles.length >= 1` (a "Default" is synthesized if a raw shape has none).
//   - Every profile `id` is a non-empty, unique string.
//   - Every profile `name` is trimmed, single-line, non-empty, <= MAX_NAME_LEN,
//     and unique across profiles (collisions get a numeric suffix).
//   - Per-profile numerics are clamped to AIM_LIMITS, bindings are well-formed,
//     and mouse→LStick activation never doubles as a binding.
//   - `globalDefaultProfileId` references an existing profile (else profiles[0]).
//   - `gameDefaults` values all reference existing profiles (dangling pruned).
//   - `version === SCHEMA_VERSION`; `revision` is a nonnegative integer.
//
// Profile, Globals, and Config all compose the same atomic field primitives
// (core/fields.ts), so the cleaning rules cannot drift between shapes.

import { AIM_LIMITS, type AimSettingKey } from './aim-settings';
import { buildDefaultBindings } from './controller-actions';
import { DEFAULT_CONFIG, normalizeConfig } from './config';
import {
	DEFAULT_HELP_COMBO,
	DEFAULT_TOGGLE_COMBO,
	bool,
	isValidMouseLStickInput,
	migrateV1Smoothing,
	normalizeAimFields,
	normalizeBindings,
	normalizeCombo,
	normalizeMouseLStick,
	normalizeOptionalCombo,
	num,
} from './fields';
import { coerceLocale } from './i18n';
import {
	hasOnlyKeys,
	isBindings,
	isCombo,
	isFiniteNumber,
	isNonEmptyString,
	isNonEmptyStringMap,
	isRecord,
	isSafeRecordKey,
	isSeenGames,
	isSupportedLocale,
} from './import-validation';
import {
	MAX_NAME_LEN,
	SCHEMA_VERSION,
	type Globals,
	type Profile,
	type ProfileFields,
	type ProfilesState,
} from './profiles-types';
import { normalizeSeenGames } from './seen-games';
import type { Config } from './types';

const PROFILES_STATE_KEYS = [
	'version',
	'revision',
	'profiles',
	'globalDefaultProfileId',
	'gameDefaults',
	'seenGames',
	'globals',
] as const;
export const PROFILE_KEYS = [
	'id',
	'name',
	'bindings',
	'sensitivity',
	'verticalScale',
	'smoothing',
	'aimMin',
	'aimCurve',
	'invertY',
	'lockPointerOnClick',
	'rawMouseInput',
	'mouseLStickInput',
	'mouseLStickMode',
	'createdAt',
	'updatedAt',
] as const;
const V1_PROFILE_KEYS = [
	'id',
	'name',
	'bindings',
	'sensitivity',
	'smoothing',
	'aimMin',
	'aimCurve',
	'invertY',
	'lockPointerOnClick',
	'mouseLStickInput',
	'mouseLStickMode',
	'createdAt',
	'updatedAt',
] as const;
export const GLOBAL_KEYS = [
	'enabled',
	'showHud',
	'locale',
	'toggleCombo',
	'helpCombo',
	'unlockCombo',
] as const;

/** Key-order-independent deep equality for JSON-shaped values. */
export function sameCanonicalJson(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left) || Array.isArray(right)) {
		return (
			Array.isArray(left) &&
			Array.isArray(right) &&
			left.length === right.length &&
			left.every((value, index) => sameCanonicalJson(value, right[index]))
		);
	}
	if (!isRecord(left) || !isRecord(right)) return false;
	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	return (
		leftKeys.length === rightKeys.length &&
		leftKeys.every((key) => Object.hasOwn(right, key) && sameCanonicalJson(left[key], right[key]))
	);
}

function finiteNum(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isNonnegativeInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Short, dependency-free, collision-resistant id; uniqueness enforced on normalize. */
export function genId(): string {
	return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Collapse whitespace, trim, fall back when empty, and bound the length. */
export function sanitizeName(raw: unknown, fallback = 'Profile'): string {
	if (typeof raw !== 'string') return fallback;
	const single = raw.replace(/\s+/g, ' ').trim();
	if (single.length === 0) return fallback;
	return single.slice(0, MAX_NAME_LEN).trimEnd();
}

/** Make `name` unique against `taken` by appending " 2", " 3", … within MAX_NAME_LEN. */
function dedupeName(name: string, taken: Set<string>): string {
	if (!taken.has(name)) return name;
	for (let i = 2; ; i++) {
		const suffix = ` ${i}`;
		const base = (
			name.length + suffix.length <= MAX_NAME_LEN
				? name
				: name.slice(0, MAX_NAME_LEN - suffix.length)
		).trimEnd();
		const candidate = base.length > 0 ? `${base}${suffix}` : suffix.trim();
		if (!taken.has(candidate)) return candidate;
	}
}

/** Clean per-profile fields through the shared atomic primitives. */
export function normalizeProfileFields(src: Record<string, unknown>): ProfileFields {
	const bindings = normalizeBindings(src.bindings) ?? buildDefaultBindings();
	return {
		bindings,
		...normalizeAimFields(src),
		invertY: bool(src.invertY, DEFAULT_CONFIG.invertY),
		lockPointerOnClick: bool(src.lockPointerOnClick, DEFAULT_CONFIG.lockPointerOnClick),
		rawMouseInput: bool(src.rawMouseInput, DEFAULT_CONFIG.rawMouseInput),
		...normalizeMouseLStick(src, bindings),
	};
}

/** Normalize one raw profile EXCEPT cross-profile id/name uniqueness. */
function normalizeProfile(raw: unknown, now: number): Profile {
	const src = isRecord(raw) ? raw : {};
	return {
		id: typeof src.id === 'string' && src.id.trim().length > 0 ? src.id : genId(),
		name: sanitizeName(src.name),
		...normalizeProfileFields(src),
		createdAt: finiteNum(src.createdAt, now),
		updatedAt: finiteNum(src.updatedAt, now),
	};
}

/** Normalize global settings without touching per-profile defaults. */
export function normalizeGlobals(raw: unknown): Globals {
	const src = isRecord(raw) ? raw : {};
	const unlockCombo = normalizeOptionalCombo(src.unlockCombo);
	return {
		enabled: bool(src.enabled, DEFAULT_CONFIG.enabled),
		...(bool(src.showHud, true) ? {} : { showHud: false }),
		locale: coerceLocale(src.locale),
		toggleCombo: normalizeCombo(src.toggleCombo, DEFAULT_TOGGLE_COMBO),
		helpCombo: normalizeCombo(src.helpCombo, DEFAULT_HELP_COMBO),
		...(unlockCombo ? { unlockCombo } : {}),
	};
}

/**
 * Defensively coerce any raw, untrusted shape into a valid ProfilesState that
 * satisfies every store invariant. Safe on `undefined`, half-migrated blobs, or
 * output from another mutator.
 */
export function normalizeProfilesState(raw: unknown): ProfilesState {
	const src = isRecord(raw) ? raw : {};
	const now = Date.now();

	const isV1 = isRecord(raw) && raw.version === 1;
	const profiles = (Array.isArray(src.profiles) ? src.profiles : []).map((p) => {
		if (isV1 && isRecord(p) && typeof p.smoothing === 'number' && Number.isFinite(p.smoothing)) {
			return normalizeProfile(
				{
					...p,
					...(p.verticalScale === undefined ? { verticalScale: 1 } : {}),
					smoothing: migrateV1Smoothing(p.smoothing),
				},
				now,
			);
		}
		return normalizeProfile(p, now);
	});
	if (profiles.length === 0) profiles.push(normalizeProfile({ name: 'Default' }, now));

	const ids = new Set<string>();
	for (const p of profiles) {
		while (ids.has(p.id)) p.id = genId();
		ids.add(p.id);
	}
	const takenNames = new Set<string>();
	for (const p of profiles) {
		p.name = dedupeName(p.name, takenNames);
		takenNames.add(p.name);
	}

	const globalDefaultProfileId =
		typeof src.globalDefaultProfileId === 'string' && ids.has(src.globalDefaultProfileId)
			? src.globalDefaultProfileId
			: profiles[0].id;

	const gameDefaults: Record<string, string> = {};
	if (isRecord(src.gameDefaults)) {
		for (const [k, v] of Object.entries(src.gameDefaults)) {
			if (isSafeRecordKey(k) && k.trim().length > 0 && typeof v === 'string' && ids.has(v))
				gameDefaults[k] = v;
		}
	}

	return {
		version: SCHEMA_VERSION,
		revision: isNonnegativeInteger(src.revision) ? src.revision : 0,
		profiles,
		globalDefaultProfileId,
		gameDefaults,
		seenGames: normalizeSeenGames(src.seenGames, now),
		globals: normalizeGlobals(src.globals),
	};
}

function isAimWithinLimits(key: AimSettingKey, value: unknown): value is number {
	return isFiniteNumber(value) && value >= AIM_LIMITS[key].min && value <= AIM_LIMITS[key].max;
}

function hasCanonicalStateInvariants(
	raw: unknown,
	expectedVersion: number,
	profileKeys: readonly string[],
	requireV2Fields: boolean,
): raw is Record<string, unknown> {
	if (
		!isRecord(raw) ||
		!hasOnlyKeys(raw, PROFILES_STATE_KEYS) ||
		raw.version !== expectedVersion ||
		!isNonnegativeInteger(raw.revision) ||
		!Array.isArray(raw.profiles) ||
		raw.profiles.length === 0 ||
		!raw.profiles.every(
			(profile) =>
				isRecord(profile) &&
				hasOnlyKeys(profile, profileKeys) &&
				isNonEmptyString(profile.id) &&
				isNonEmptyString(profile.name) &&
				sanitizeName(profile.name) === profile.name &&
				isBindings(profile.bindings) &&
				isAimWithinLimits('sensitivity', profile.sensitivity) &&
				(!requireV2Fields || isAimWithinLimits('verticalScale', profile.verticalScale)) &&
				isAimWithinLimits('smoothing', profile.smoothing) &&
				isAimWithinLimits('aimMin', profile.aimMin) &&
				isAimWithinLimits('aimCurve', profile.aimCurve) &&
				typeof profile.invertY === 'boolean' &&
				typeof profile.lockPointerOnClick === 'boolean' &&
				(!requireV2Fields || typeof profile.rawMouseInput === 'boolean') &&
				(profile.mouseLStickInput === null ||
					(typeof profile.mouseLStickInput === 'string' &&
						isValidMouseLStickInput(profile.mouseLStickInput) &&
						!Object.hasOwn(profile.bindings, profile.mouseLStickInput))) &&
				(profile.mouseLStickMode === 'hold' || profile.mouseLStickMode === 'toggle') &&
				isFiniteNumber(profile.createdAt) &&
				isFiniteNumber(profile.updatedAt),
		) ||
		!isRecord(raw.globals) ||
		!hasOnlyKeys(raw.globals, GLOBAL_KEYS) ||
		!isSupportedLocale(raw.globals.locale) ||
		typeof raw.globals.enabled !== 'boolean' ||
		('showHud' in raw.globals && raw.globals.showHud !== false) ||
		!isCombo(raw.globals.toggleCombo) ||
		!isCombo(raw.globals.helpCombo) ||
		('unlockCombo' in raw.globals && !isCombo(raw.globals.unlockCombo)) ||
		!isNonEmptyString(raw.globalDefaultProfileId) ||
		!isNonEmptyStringMap(raw.gameDefaults) ||
		!isSeenGames(raw.seenGames)
	) {
		return false;
	}
	const profiles = raw.profiles as Profile[];
	const ids = new Set(profiles.map((profile) => profile.id));
	const names = new Set(profiles.map((profile) => profile.name));
	return (
		ids.size === profiles.length &&
		names.size === profiles.length &&
		ids.has(raw.globalDefaultProfileId) &&
		Object.values(raw.gameDefaults).every((id) => ids.has(id))
	);
}

/** Strictly accept only fully normalized v2 state on privileged wire boundaries. */
export function isCanonicalProfilesState(raw: unknown): raw is ProfilesState {
	return (
		hasCanonicalStateInvariants(raw, SCHEMA_VERSION, PROFILE_KEYS, true) &&
		sameCanonicalJson(raw, normalizeProfilesState(raw))
	);
}

/** Accept canonical v1.0.x / v1.1.0 stored/synced states so Sync restore can migrate them to v2. */
export function isCanonicalV1ProfilesState(raw: unknown): boolean {
	return hasCanonicalStateInvariants(raw, 1, V1_PROFILE_KEYS, false);
}

/**
 * Merge the global settings with one named profile (falling back to profiles[0])
 * into a full Config for the mapper / render path.
 */
export function projectProfileConfig(state: ProfilesState, profileId: string): Config {
	const profile = state.profiles.find((p) => p.id === profileId) ?? state.profiles[0];
	return normalizeConfig({
		...state.globals,
		showHud: state.globals.showHud ?? true,
		sensitivity: profile.sensitivity,
		verticalScale: profile.verticalScale,
		smoothing: profile.smoothing,
		aimMin: profile.aimMin,
		aimCurve: profile.aimCurve,
		invertY: profile.invertY,
		lockPointerOnClick: profile.lockPointerOnClick,
		rawMouseInput: profile.rawMouseInput,
		mouseLStickInput: profile.mouseLStickInput,
		mouseLStickMode: profile.mouseLStickMode,
		bindings: profile.bindings,
	});
}

/**
 * Resolve which profile a tab should use:
 *   1. `sessionOverride` (this tab's explicit pick) if it names a live profile,
 *   2. `gameDefaults[productId]` if live,
 *   3. `globalDefaultProfileId`,
 *   4. `profiles[0].id`.
 */
export function resolveProfileId(
	state: ProfilesState,
	productId: string | null,
	sessionOverride: string | null,
): string {
	const ids = new Set(state.profiles.map((p) => p.id));
	if (sessionOverride != null && ids.has(sessionOverride)) return sessionOverride;
	if (productId != null && Object.hasOwn(state.gameDefaults, productId)) {
		const mapped = state.gameDefaults[productId];
		if (ids.has(mapped)) return mapped;
	}
	if (ids.has(state.globalDefaultProfileId)) return state.globalDefaultProfileId;
	return state.profiles[0].id;
}

/**
 * Create a fresh, valid Profile with a new id and fresh timestamps. `base`
 * seeds the per-profile fields; its id/name/timestamps are ignored.
 */
export function createProfile(name: string, base?: Partial<Profile>): Profile {
	const now = Date.now();
	return {
		id: genId(),
		name: sanitizeName(name),
		...normalizeProfileFields({ ...base }),
		createdAt: now,
		updatedAt: now,
	};
}

/**
 * Migrate a flat legacy Config into a ProfilesState: globals split out, the
 * per-profile fields carried into a single "Default" profile.
 */
export function migrateLegacyConfig(rawConfig: unknown): ProfilesState {
	const cfg = normalizeConfig(rawConfig);
	const migratedSmoothing =
		isRecord(rawConfig) &&
		typeof rawConfig.smoothing === 'number' &&
		Number.isFinite(rawConfig.smoothing)
			? migrateV1Smoothing(rawConfig.smoothing)
			: cfg.smoothing;
	const now = Date.now();
	const profile: Profile = {
		id: genId(),
		name: 'Default',
		...normalizeProfileFields({
			...(cfg as unknown as Record<string, unknown>),
			smoothing: migratedSmoothing,
		}),
		createdAt: now,
		updatedAt: now,
	};
	return normalizeProfilesState({
		version: SCHEMA_VERSION,
		profiles: [profile],
		globalDefaultProfileId: profile.id,
		gameDefaults: {},
		seenGames: {},
		globals: normalizeGlobals(cfg),
	});
}
