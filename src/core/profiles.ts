// Profile store: data model + pure, framework-free helpers.
//
// This module owns:
//   - the durable ProfilesState shape (key `profiles`),
//   - the ephemeral tab/frame TabProfile shape,
//   - every pure transform over those shapes (normalize / resolve / mutate).
//
// Hard rules for this file:
//   - NO `chrome.*`, NO storage, NO Svelte, NO DOM. Pure logic only.
//   - Every mutator treats ProfilesState as IMMUTABLE — it returns a brand-new
//     state and never mutates its inputs. This keeps Svelte reactivity and the
//     `storage.onChanged` broadcast bus honest (a changed reference == a change).
//   - Every mutator re-runs `normalizeProfilesState` on its result so the store
//     invariants below can NEVER be violated, no matter how a caller composes
//     operations. The invariants are the contract other agents rely on.
//
// Store invariants (always true of a normalized ProfilesState):
//   - `profiles.length >= 1` (a "Default" is synthesized if a raw shape has none).
//   - Every profile `id` is a non-empty, unique string.
//   - Every profile `name` is trimmed, single-line, non-empty, <= MAX_NAME_LEN,
//     and unique across profiles (collisions get a numeric suffix).
//   - Per-profile numerics are clamped to AIM_LIMITS and bindings are well-formed
//     (we reuse config.ts's `normalizeConfig` so the cleaning logic can't drift).
//   - `globalDefaultProfileId` references an existing profile (else profiles[0]).
//   - `gameDefaults` values all reference existing profiles (dangling pruned).
//   - `version === SCHEMA_VERSION`.
//   - `revision` is a nonnegative, worker-owned durable authority sequence.
//
// The reuse-`normalizeConfig` choice is deliberate: config.ts already owns the
// only correct definitions of "valid bindings" and "clamped aim", but keeps
// `normalizeBindings` / `normalizeCombo` private. Rather than replicate (and
// risk drift), we project a profile's fields into a throwaway `Config`, run it
// through `normalizeConfig`, and read the cleaned fields back out. Same for the
// global combos. This is the single defensive discipline for the whole feature.

import { DEFAULT_CONFIG, isValidMouseLStickInput, normalizeConfig } from './config';
import {
	hasOnlyKeys,
	isBindings,
	isCombo,
	isFiniteNumber,
	isNonEmptyString,
	isNonEmptyStringMap,
	isSafeRecordKey,
	isSeenGames,
	isSupportedLocale,
} from './import-validation';
import { CONTROLLER_ACTIONS, actionKey, buildDefaultBindings } from './controller-actions';
import type { Locale } from '../paraglide/runtime.js';
import type { Action, Bindings, Combo, Config } from './types';
import { coerceSeenGameImageFields, mergeSeenGameImageFields } from './game-art';
import { normalizePlayLocale } from './game-locale';
import type { GameImageKind, GameSurface } from './game-surfaces';

/** Schema marker persisted with the store; bump on a breaking shape change. */
export const SCHEMA_VERSION = 1;

/** Upper bound on a profile name (single line, trimmed, deduped). */
const MAX_NAME_LEN = 40;

/** A named bundle of binds + per-profile aim/behavior. */
export interface Profile {
	/** Stable, unique, non-empty id (generated when missing). */
	id: string;
	/** Display name: trimmed, single-line, non-empty, <= MAX_NAME_LEN, unique. */
	name: string;
	/** input id -> action (validated via the same path config.ts uses). */
	bindings: Bindings;
	/** Mouse pixels -> right-stick deflection (clamped to AIM_LIMITS). */
	sensitivity: number;
	/** Right-stick smoothing (clamped to AIM_LIMITS). */
	smoothing: number;
	/** Minimum non-zero stick output (clamped to AIM_LIMITS). */
	aimMin: number;
	/** Aim response curve (clamped to AIM_LIMITS). */
	aimCurve: number;
	invertY: boolean;
	lockPointerOnClick: boolean;
	/** Optional activation input for temporary mouse→left-stick mode. */
	mouseLStickInput: string | null;
	/** Hold while pressed, or toggle latch on fresh non-repeat press. */
	mouseLStickMode: 'hold' | 'toggle';
	/** Creation timestamp (ms epoch); finite. */
	createdAt: number;
	/** Last-mutation timestamp (ms epoch); finite. */
	updatedAt: number;
}

/**
 * Settings that are global, not per-profile (see plan §3.1). These ride
 * alongside profiles in the durable store and are projected into a full Config
 * together with the active profile by `projectProfileConfig`.
 */
export interface Globals {
	enabled: boolean;
	/** Omitted when true (canonical backward-compat with v1.0.x stored/sync shapes); false when hidden. */
	showHud?: boolean;
	locale: Locale;
	toggleCombo: Combo;
	helpCombo: Combo;
}

/** Fields a narrow profile update may change. Identity and timestamps stay owned by core. */
export type ProfilePatch = Partial<
	Pick<
		Profile,
		| 'name'
		| 'bindings'
		| 'sensitivity'
		| 'smoothing'
		| 'aimMin'
		| 'aimCurve'
		| 'invertY'
		| 'lockPointerOnClick'
		| 'mouseLStickInput'
		| 'mouseLStickMode'
	>
>;

/** A label registry entry: the human title last seen for a product id. */
export interface SeenGame {
	name: string;
	slug: string;
	/** Last-seen timestamp (ms epoch); finite. */
	lastSeen: number;
	/**
	 * Best-effort poster/box-art URL captured from the live Xbox page (Microsoft
	 * Store catalog image, e.g. store-images.s-microsoft.com). Optional: absent
	 * until art is seen, and never required for resolution — purely cosmetic.
	 */
	imageUrl?: string;
	/** Xbox page surface where metadata was last observed. */
	surface?: GameSurface;
	/** Whether imageUrl was classified as box poster or square tile art. */
	imageKind?: GameImageKind;
	/** Locale segment from www.xbox.com/play routes when known (e.g. en-US). */
	locale?: string;
}

/** The durable store persisted under the `profiles` key. */
export interface ProfilesState {
	/** Schema marker; always SCHEMA_VERSION after normalization. */
	version: number;
	/** Worker-owned monotonic authority sequence. Never imported as ordering authority. */
	revision: number;
	/** Non-empty list of profiles. */
	profiles: Profile[];
	/** Fallback profile id when no per-game default applies. */
	globalDefaultProfileId: string;
	/** productId -> profileId. Dangling values are pruned on normalize. */
	gameDefaults: Record<string, string>;
	/** productId -> label registry entry. */
	seenGames: Record<string, SeenGame>;
	/** Global (non-per-profile) settings. */
	globals: Globals;
}

const PROFILES_STATE_KEYS = [
	'version',
	'revision',
	'profiles',
	'globalDefaultProfileId',
	'gameDefaults',
	'seenGames',
	'globals',
] as const;
const PROFILE_KEYS = [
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
const GLOBAL_KEYS = ['enabled', 'showHud', 'locale', 'toggleCombo', 'helpCombo'] as const;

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

/** Strictly accept only fully normalized state on privileged wire boundaries. */
export function isCanonicalProfilesState(raw: unknown): raw is ProfilesState {
	if (
		!isRecord(raw) ||
		!hasOnlyKeys(raw, PROFILES_STATE_KEYS) ||
		raw.version !== SCHEMA_VERSION ||
		!isNonnegativeInteger(raw.revision) ||
		!Array.isArray(raw.profiles) ||
		raw.profiles.length === 0 ||
		!raw.profiles.every(
			(profile) =>
				isRecord(profile) &&
				hasOnlyKeys(profile, PROFILE_KEYS) &&
				isNonEmptyString(profile.id) &&
				isNonEmptyString(profile.name) &&
				isBindings(profile.bindings) &&
				isFiniteNumber(profile.sensitivity) &&
				isFiniteNumber(profile.smoothing) &&
				isFiniteNumber(profile.aimMin) &&
				isFiniteNumber(profile.aimCurve) &&
				typeof profile.invertY === 'boolean' &&
				typeof profile.lockPointerOnClick === 'boolean' &&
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
		!isNonEmptyString(raw.globalDefaultProfileId) ||
		!isNonEmptyStringMap(raw.gameDefaults) ||
		!isSeenGames(raw.seenGames)
	)
		return false;
	const profiles = raw.profiles as Profile[];
	const ids = new Set(profiles.map((profile) => profile.id));
	const names = new Set(profiles.map((profile) => profile.name));
	return (
		ids.size === profiles.length &&
		names.size === profiles.length &&
		ids.has(raw.globalDefaultProfileId) &&
		Object.values(raw.gameDefaults).every((id) => ids.has(id)) &&
		sameCanonicalJson(raw, normalizeProfilesState(raw))
	);
}

/**
 * Ephemeral tab/frame record kept in `chrome.storage.session`. Defined here
 * (not in a chrome-aware module) so it stays a
 * pure shape other layers can import without pulling in storage code.
 */
export interface TabProfile {
	productId: string | null;
	slug: string | null;
	profileId: string;
	/** Unique token generated once by each content-script document. */
	documentToken: string;
	/**
	 * True only for an explicit overlay pick. Bridge honors it only when this token
	 * matches current document, so SPA navigation stays sticky but full reloads reset.
	 */
	explicit: boolean;
}

/** The kinds of issue `validateBindPlan` / `inProfileConflict` can surface. */
export type BindIssueKind = 'in-profile' | 'global-collision' | 'unmapped';

/**
 * A typed binding issue. Which fields are set depends on `kind`:
 *   - 'global-collision': `inputId` + `comboKind` (blocking at save time).
 *   - 'unmapped':         `actionKey` (blocking coverage requirement at save time).
 *   - 'in-profile':       `inputId` + `currentActionKey` (produced at EDIT time
 *                          by `inProfileConflict`, NOT by `validateBindPlan`).
 */
export type GlobalCollisionKind = 'toggle' | 'help';
export type GlobalCollisionResult = GlobalCollisionKind | 'both' | null;

export interface BindIssue {
	kind: BindIssueKind;
	inputId?: string;
	actionKey?: string;
	currentActionKey?: string;
	comboKind?: GlobalCollisionKind;
	message?: string;
}

// ---------------------------------------------------------------------------
// Internal pure utilities
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Coerce to a finite number, else a fallback. */
function finiteNum(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isNonnegativeInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Generate a short, dependency-free, collision-resistant id. Timestamp (base36)
 * plus random suffix is plenty unique for a handful of local profiles; uniqueness
 * is additionally enforced against the live set in `normalizeProfilesState`.
 */
function genId(): string {
	return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Sanitize a profile name: collapse all whitespace (incl. newlines) to single
 * spaces, trim, fall back to "Profile" when empty, and bound the length. This is
 * the single-line / non-empty / bounded half of the name invariant; the
 * uniqueness half is enforced separately by `dedupeName` (which needs the set of
 * names already taken).
 */
function sanitizeName(raw: unknown, fallback = 'Profile'): string {
	if (typeof raw !== 'string') return fallback;
	const single = raw.replace(/\s+/g, ' ').trim();
	if (single.length === 0) return fallback;
	return single.slice(0, MAX_NAME_LEN).trimEnd();
}

/**
 * Make `name` unique against `taken` by appending " 2", " 3", … The base is
 * trimmed if needed so the suffixed result still respects MAX_NAME_LEN.
 */
function dedupeName(name: string, taken: Set<string>): string {
	if (!taken.has(name)) return name;
	let i = 2;
	for (;;) {
		const suffix = ` ${i}`;
		const rawBase =
			name.length + suffix.length <= MAX_NAME_LEN
				? name
				: name.slice(0, MAX_NAME_LEN - suffix.length);
		const base = rawBase.trimEnd();
		const candidate = base.length > 0 ? `${base}${suffix}` : suffix.trim();
		if (!taken.has(candidate)) return candidate;
		i++;
	}
}

/**
 * Clean the per-profile fields (bindings + aim + behavior booleans) by routing
 * them through config.ts's `normalizeConfig`. We hand it ONLY the per-profile
 * fields; the global fields it fills in (enabled/locale/combos) are defaults we
 * discard here. This reuses the one true binding-validation + aim-clamping path.
 */
function normalizeProfileFields(
	src: Record<string, unknown>,
): Pick<
	Profile,
	| 'bindings'
	| 'sensitivity'
	| 'smoothing'
	| 'aimMin'
	| 'aimCurve'
	| 'invertY'
	| 'lockPointerOnClick'
	| 'mouseLStickInput'
	| 'mouseLStickMode'
> {
	const cfg = normalizeConfig({
		bindings: src.bindings,
		sensitivity: src.sensitivity,
		smoothing: src.smoothing,
		aimMin: src.aimMin,
		aimCurve: src.aimCurve,
		invertY: src.invertY,
		lockPointerOnClick: src.lockPointerOnClick,
		mouseLStickInput: src.mouseLStickInput,
		mouseLStickMode: src.mouseLStickMode,
	});
	return {
		bindings: cfg.bindings,
		sensitivity: cfg.sensitivity,
		smoothing: cfg.smoothing,
		aimMin: cfg.aimMin,
		aimCurve: cfg.aimCurve,
		invertY: cfg.invertY,
		lockPointerOnClick: cfg.lockPointerOnClick,
		// One physical input cannot both activate the mode and drive a controller
		// action. Preserve the controller binding when normalizing untrusted data.
		mouseLStickInput:
			cfg.mouseLStickInput && Object.hasOwn(cfg.bindings, cfg.mouseLStickInput)
				? null
				: cfg.mouseLStickInput,
		mouseLStickMode: cfg.mouseLStickMode,
	};
}

/**
 * Normalize a single raw profile into a valid Profile EXCEPT for cross-profile
 * uniqueness (id + name), which can only be enforced against the whole set and
 * is handled by `normalizeProfilesState`.
 */
function normalizeProfile(raw: unknown, now: number): Profile {
	const src = isRecord(raw) ? raw : {};
	const id = typeof src.id === 'string' && src.id.trim().length > 0 ? src.id : genId();
	const createdAt = finiteNum(src.createdAt, now);
	return {
		id,
		name: sanitizeName(src.name),
		...normalizeProfileFields(src),
		createdAt,
		updatedAt: finiteNum(src.updatedAt, now),
	};
}

/** Synthesize the seed "Default" profile from DEFAULT_CONFIG. */
function defaultProfile(now: number): Profile {
	return {
		id: genId(),
		name: 'Default',
		bindings: buildDefaultBindings(),
		sensitivity: DEFAULT_CONFIG.sensitivity,
		smoothing: DEFAULT_CONFIG.smoothing,
		aimMin: DEFAULT_CONFIG.aimMin,
		aimCurve: DEFAULT_CONFIG.aimCurve,
		invertY: DEFAULT_CONFIG.invertY,
		lockPointerOnClick: DEFAULT_CONFIG.lockPointerOnClick,
		mouseLStickInput: DEFAULT_CONFIG.mouseLStickInput,
		mouseLStickMode: DEFAULT_CONFIG.mouseLStickMode,
		createdAt: now,
		updatedAt: now,
	};
}

/**
 * Normalize the global (non-per-profile) settings. We project them through
 * `normalizeConfig` too so the combos go through the same `normalizeCombo` logic
 * config.ts owns, and locale through `coerceLocale`.
 */
function normalizeGlobals(raw: unknown): Globals {
	const src = isRecord(raw) ? raw : {};
	const cfg = normalizeConfig({
		enabled: src.enabled,
		showHud: src.showHud,
		locale: src.locale,
		toggleCombo: src.toggleCombo,
		helpCombo: src.helpCombo,
	});
	return {
		enabled: cfg.enabled,
		...(cfg.showHud ? {} : { showHud: false }),
		locale: cfg.locale,
		toggleCombo: cfg.toggleCombo,
		helpCombo: cfg.helpCombo,
	};
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Defensively coerce any raw, untrusted shape into a valid ProfilesState that
 * satisfies every store invariant (see file header). Safe to call on anything:
 * `undefined`, a half-migrated blob, or output from another mutator.
 */
export function normalizeProfilesState(raw: unknown): ProfilesState {
	const src = isRecord(raw) ? raw : {};
	const now = Date.now();

	// Profiles: normalize each, guaranteeing >= 1 by synthesizing a Default.
	const rawProfiles = Array.isArray(src.profiles) ? src.profiles : [];
	const profiles = rawProfiles.map((p) => normalizeProfile(p, now));
	if (profiles.length === 0) profiles.push(defaultProfile(now));

	// Enforce unique ids (regenerate on any clash).
	const seenIds = new Set<string>();
	for (const p of profiles) {
		while (seenIds.has(p.id)) p.id = genId();
		seenIds.add(p.id);
	}

	// Enforce unique names (suffix on clash).
	const takenNames = new Set<string>();
	for (const p of profiles) {
		const unique = dedupeName(p.name, takenNames);
		p.name = unique;
		takenNames.add(unique);
	}

	const ids = seenIds;

	// globalDefaultProfileId must reference an existing profile.
	const globalDefaultProfileId =
		typeof src.globalDefaultProfileId === 'string' && ids.has(src.globalDefaultProfileId)
			? src.globalDefaultProfileId
			: profiles[0].id;

	// gameDefaults: keep keys as-is (excluding prototype keys); prune entries whose value is not a live id.
	const gameDefaults: Record<string, string> = {};
	if (isRecord(src.gameDefaults)) {
		for (const [k, v] of Object.entries(src.gameDefaults)) {
			if (isSafeRecordKey(k) && k.trim().length > 0 && typeof v === 'string' && ids.has(v))
				gameDefaults[k] = v;
		}
	}

	// seenGames: coerce each entry's fields; keys kept as-is (excluding prototype keys).
	const seenGames: Record<string, SeenGame> = {};
	if (isRecord(src.seenGames)) {
		for (const [k, v] of Object.entries(src.seenGames)) {
			if (!isSafeRecordKey(k) || k.trim().length === 0 || !isRecord(v)) continue;
			const surface =
				v.surface === 'xbox-play' || v.surface === 'play-preview' ? v.surface : undefined;
			const image = coerceSeenGameImageFields(v.imageUrl, v.imageKind);
			const locale = typeof v.locale === 'string' ? normalizePlayLocale(v.locale) : undefined;
			seenGames[k] = {
				name: typeof v.name === 'string' ? v.name : '',
				slug: typeof v.slug === 'string' ? v.slug : '',
				lastSeen: finiteNum(v.lastSeen, now),
				...(image.imageUrl ? { imageUrl: image.imageUrl } : {}),
				...(image.imageKind ? { imageKind: image.imageKind } : {}),
				...(surface ? { surface } : {}),
				...(locale ? { locale } : {}),
			};
		}
	}

	return {
		version: SCHEMA_VERSION,
		revision: isNonnegativeInteger(src.revision) ? src.revision : 0,
		profiles,
		globalDefaultProfileId,
		gameDefaults,
		seenGames,
		globals: normalizeGlobals(src.globals),
	};
}

/**
 * Merge the global settings with one named profile (falling back to profiles[0]
 * when the id is unknown) into a full Config for the mapper / render path. The
 * result is run through `normalizeConfig` for a final safety pass.
 */
export function projectProfileConfig(state: ProfilesState, profileId: string): Config {
	const profile = state.profiles.find((p) => p.id === profileId) ?? state.profiles[0];
	return normalizeConfig({
		enabled: state.globals.enabled,
		showHud: state.globals.showHud ?? true,
		locale: state.globals.locale,
		sensitivity: profile.sensitivity,
		smoothing: profile.smoothing,
		aimMin: profile.aimMin,
		aimCurve: profile.aimCurve,
		invertY: profile.invertY,
		lockPointerOnClick: profile.lockPointerOnClick,
		mouseLStickInput: profile.mouseLStickInput,
		mouseLStickMode: profile.mouseLStickMode,
		toggleCombo: state.globals.toggleCombo,
		helpCombo: state.globals.helpCombo,
		bindings: profile.bindings,
	});
}

/**
 * Resolve which profile a tab should use. Precedence (plan §5):
 *   1. `sessionOverride` — this tab's overlay pick, if it names a live profile.
 *   2. `gameDefaults[productId]` — the per-game default, if productId is set and
 *      the mapping points at a live profile.
 *   3. `globalDefaultProfileId`.
 *   4. `profiles[0].id` — the last-resort floor (always exists, >= 1 profile).
 */
export function resolveProfileId(
	state: ProfilesState,
	productId: string | null,
	sessionOverride: string | null,
): string {
	const ids = new Set(state.profiles.map((p) => p.id));
	if (sessionOverride != null && ids.has(sessionOverride)) return sessionOverride;
	if (productId != null) {
		const mapped = Object.hasOwn(state.gameDefaults, productId)
			? state.gameDefaults[productId]
			: undefined;
		if (mapped != null && ids.has(mapped)) return mapped;
	}
	if (ids.has(state.globalDefaultProfileId)) return state.globalDefaultProfileId;
	return state.profiles[0].id;
}

/**
 * Create a fresh, valid Profile with a new id and timestamps. `base` seeds the
 * per-profile fields (binds + aim + behavior); any id/name on `base` is ignored
 * (id is always fresh, name comes from `name`). The fields are cleaned through
 * the same normalization path everything else uses. Cross-profile name dedupe
 * happens when the profile is added to a state (see `addProfile`).
 */
export function createProfile(name: string, base?: Partial<Profile>): Profile {
	const now = Date.now();
	return {
		id: genId(),
		name: sanitizeName(name),
		...normalizeProfileFields({
			bindings: base?.bindings,
			sensitivity: base?.sensitivity,
			smoothing: base?.smoothing,
			aimMin: base?.aimMin,
			aimCurve: base?.aimCurve,
			invertY: base?.invertY,
			lockPointerOnClick: base?.lockPointerOnClick,
			mouseLStickInput: base?.mouseLStickInput,
			mouseLStickMode: base?.mouseLStickMode,
		}),
		createdAt: finiteNum(base?.createdAt, now),
		updatedAt: now,
	};
}

/** Append a profile and re-normalize (dedupes id/name, keeps invariants). */
export function addProfile(state: ProfilesState, profile: Profile): ProfilesState {
	return normalizeProfilesState({ ...state, profiles: [...state.profiles, profile] });
}

/**
 * Patch one profile's mutable fields immutably. Maps the profile list and, for
 * the profile whose id matches, shallow-merges `patch` over it and bumps
 * `updatedAt` to now; every other profile is left untouched. The result is run
 * through `normalizeProfilesState` so the patched fields are cleaned (bindings
 * validated, aim clamped, name deduped) — a caller can't smuggle a broken shape
 * in through a patch. An unknown id is a no-op: the state is returned normalized
 * but otherwise unchanged. This is the single generic mutator the popup/options/
 * bridge consumers route their per-profile edits through.
 */
export function updateProfile(
	state: ProfilesState,
	id: string,
	patch: ProfilePatch,
): ProfilesState {
	const now = Date.now();
	const profiles = state.profiles.map((p) =>
		p.id === id ? { ...p, ...patch, updatedAt: now } : p,
	);
	return normalizeProfilesState({ ...state, profiles });
}

/** Narrow binding mutation: each input writes an Action or null to delete it. */
export type BindingDelta = Record<string, Action | null>;

export function updateProfileBindings(
	state: ProfilesState,
	id: string,
	delta: BindingDelta,
): ProfilesState {
	return saveProfile(state, id, {}, delta);
}

/** Apply profile fields and per-input binding changes as one normalized update. */
export function saveProfile(
	state: ProfilesState,
	id: string,
	patch: ProfilePatch,
	delta: BindingDelta,
): ProfilesState {
	const profile = state.profiles.find((entry) => entry.id === id);
	if (!profile) return state;
	const bindings = { ...(patch.bindings ?? profile.bindings) };
	for (const [inputId, action] of Object.entries(delta)) {
		if (!isSafeRecordKey(inputId)) continue;
		if (action) bindings[inputId] = action;
		else delete bindings[inputId];
	}
	return updateProfile(state, id, { ...patch, bindings });
}

/** Rename a profile (no-op for unknown ids after normalize); bumps updatedAt. */
export function renameProfile(state: ProfilesState, id: string, name: string): ProfilesState {
	return updateProfile(state, id, { name });
}

/**
 * Duplicate a profile with a fresh id and the name "⟨name⟩ copy" (deduped by
 * normalize). No-op when the id is unknown.
 */
export function duplicateProfile(state: ProfilesState, id: string): ProfilesState {
	const src = state.profiles.find((p) => p.id === id);
	if (!src) return state;
	return addProfile(state, createProfile(`${src.name} copy`, src));
}

/**
 * Delete a profile. GUARD: refuses to delete the last profile (returns the state
 * unchanged) so the >= 1 invariant holds. Reassigns `globalDefaultProfileId` to
 * profiles[0] of the resulting list when it pointed at the deleted id, and
 * PRUNES any `gameDefaults` entries that pointed at the deleted id (so those
 * games fall through to the global default per §5). No-op when the id is unknown.
 */
export function deleteProfile(state: ProfilesState, id: string): ProfilesState {
	if (state.profiles.length <= 1) return state;
	if (!state.profiles.some((p) => p.id === id)) return state;
	const remaining = state.profiles.filter((p) => p.id !== id);
	const fallbackId = remaining[0].id;
	const globalDefaultProfileId =
		state.globalDefaultProfileId === id ? fallbackId : state.globalDefaultProfileId;
	// PRUNE gameDefaults pointing at the deleted id (don't reassign): resolution
	// then falls through to the global default per the §5 precedence model.
	const gameDefaults: Record<string, string> = {};
	for (const [k, v] of Object.entries(state.gameDefaults)) {
		if (v !== id) gameDefaults[k] = v;
	}
	return normalizeProfilesState({
		...state,
		profiles: remaining,
		globalDefaultProfileId,
		gameDefaults,
	});
}

/** Patch globals through the canonical normalizer. */
export function updateGlobals(state: ProfilesState, patch: Partial<Globals>): ProfilesState {
	return normalizeProfilesState({ ...state, globals: { ...state.globals, ...patch } });
}

/** Set the global default profile (normalize falls back if the id is unknown). */
export function setGlobalDefault(state: ProfilesState, profileId: string): ProfilesState {
	return normalizeProfilesState({ ...state, globalDefaultProfileId: profileId });
}

/**
 * Map a product id to a profile (normalize prunes it if profileId is unknown).
 */
export function setGameDefault(
	state: ProfilesState,
	productId: string,
	profileId: string,
): ProfilesState {
	if (!isSafeRecordKey(productId)) return normalizeProfilesState(state);
	return normalizeProfilesState({
		...state,
		gameDefaults: { ...state.gameDefaults, [productId]: profileId },
	});
}

/** Remove a per-game default (reverts that game to the global default). */
export function clearGameDefault(state: ProfilesState, productId: string): ProfilesState {
	if (!isSafeRecordKey(productId)) return normalizeProfilesState(state);
	const gameDefaults = { ...state.gameDefaults };
	delete gameDefaults[productId];
	return normalizeProfilesState({ ...state, gameDefaults });
}

/** Clear every per-game assignment while preserving all other state unchanged. */
export function clearAllGameDefaults(state: ProfilesState): ProfilesState {
	if (Object.keys(state.gameDefaults).length === 0) return state;
	return normalizeProfilesState({ ...state, gameDefaults: {} });
}

/** Remove a Mapping row and its per-game assignment in one pure state transition. */
export function removeSeenGame(state: ProfilesState, productId: string): ProfilesState {
	if (
		!isSafeRecordKey(productId) ||
		(!Object.hasOwn(state.seenGames, productId) && !Object.hasOwn(state.gameDefaults, productId))
	)
		return state;
	const seenGames = { ...state.seenGames };
	const gameDefaults = { ...state.gameDefaults };
	delete seenGames[productId];
	delete gameDefaults[productId];
	return normalizeProfilesState({ ...state, seenGames, gameDefaults });
}

/**
 * Merge one page observation into a game registry entry. Observations are
 * deliberately partial: callers never send a stale whole record, so concurrent
 * name/art captures cannot erase fields discovered by another context.
 */
export interface SeenGameObservation {
	name?: string;
	slug?: string;
	imageUrl?: string;
	surface?: GameSurface;
	imageKind?: GameImageKind;
	locale?: string;
	/** Refresh-only guard: mutation is a no-op if user removed entry meanwhile. */
	requireExisting?: boolean;
	/** True only for first observation of this product in one page lifetime. */
	touchLastSeen: boolean;
}

function richerText(existing: string, incoming: string | undefined): string {
	const candidate = incoming?.trim() ?? '';
	if (!candidate) return existing;
	return candidate.length > existing.trim().length ? candidate : existing;
}

/**
 * Name merge: trusted surface observations (identity-bound h1/route) replace the
 * stored name even when shorter; legacy observations keep richer-name behavior.
 */
function mergeObservationName(
	existing: SeenGame | undefined,
	observation: SeenGameObservation,
): string {
	const incoming = observation.name?.trim() ?? '';
	if (!incoming) return existing?.name ?? '';
	if (observation.surface) return incoming;
	return richerText(existing?.name ?? '', incoming);
}

/**
 * Slug merge: validated route slug on a trusted surface replaces; otherwise keep
 * the richer existing slug.
 */
function mergeObservationSlug(
	existing: SeenGame | undefined,
	observation: SeenGameObservation,
): string {
	const incoming = observation.slug?.trim() ?? '';
	if (!incoming) return existing?.slug ?? '';
	if (observation.surface) return incoming;
	return richerText(existing?.slug ?? '', incoming);
}

/**
 * Pure, single-source merge policy for partial live metadata observations.
 * Empty samples never erase trusted name, slug, image, surface, or locale.
 */
export function mergeSeenGameObservation(
	existing: SeenGame | undefined,
	observation: SeenGameObservation,
	now: number,
): SeenGame {
	const image = mergeSeenGameImageFields(existing, {
		imageUrl: observation.imageUrl,
		imageKind: observation.imageKind,
	});
	const surface = observation.surface ?? existing?.surface;
	const locale =
		(observation.locale ? normalizePlayLocale(observation.locale) : undefined) ?? existing?.locale;
	return {
		name: mergeObservationName(existing, observation),
		slug: mergeObservationSlug(existing, observation),
		// Real route visits touch once; later art/title enrichment preserves
		// this timestamp rather than making sort order churn.
		lastSeen: observation.touchLastSeen || !existing ? now : existing.lastSeen,
		...(image.imageUrl ? { imageUrl: image.imageUrl } : {}),
		...(image.imageKind ? { imageKind: image.imageKind } : {}),
		...(surface ? { surface } : {}),
		...(locale ? { locale } : {}),
	};
}

/** Atomically merge a partial observation against current worker authority. */
export function observeSeenGame(
	state: ProfilesState,
	productId: string,
	observation: SeenGameObservation,
): ProfilesState {
	if (!isSafeRecordKey(productId) || productId.trim().length === 0) return state;
	const existing = Object.hasOwn(state.seenGames, productId)
		? state.seenGames[productId]
		: undefined;
	if (observation.requireExisting && !existing) return state;
	const game = mergeSeenGameObservation(existing, observation, Date.now());
	return normalizeProfilesState({
		...state,
		seenGames: { ...state.seenGames, [productId]: game },
	});
}

/**
 * Serialized worker mutations accept only narrow operations. Full-state imports
 * use the dedicated validated worker route.
 */
export type ProfilesMutationCommand =
	| { type: 'add-profile'; profile: Profile }
	| { type: 'update-profile'; id: string; patch: ProfilePatch }
	| { type: 'update-profile-bindings'; id: string; delta: BindingDelta }
	| { type: 'save-profile'; id: string; patch: ProfilePatch; delta: BindingDelta }
	| { type: 'rename-profile'; id: string; name: string }
	| { type: 'duplicate-profile'; id: string }
	| { type: 'delete-profile'; id: string }
	| { type: 'update-globals'; patch: Partial<Globals> }
	| { type: 'set-global-default'; profileId: string }
	| { type: 'set-game-default'; productId: string; profileId: string }
	| { type: 'clear-game-default'; productId: string }
	| { type: 'clear-all-game-defaults' }
	| { type: 'remove-seen-game'; productId: string }
	| { type: 'observe-seen-game'; productId: string; observation: SeenGameObservation };

/** Apply one ProfilesMutationCommand without I/O. */
export function applyProfilesMutation(
	state: ProfilesState,
	command: ProfilesMutationCommand,
): ProfilesState {
	switch (command.type) {
		case 'add-profile':
			return addProfile(state, command.profile);
		case 'update-profile':
			return updateProfile(state, command.id, command.patch);
		case 'update-profile-bindings':
			return updateProfileBindings(state, command.id, command.delta);
		case 'save-profile':
			return saveProfile(state, command.id, command.patch, command.delta);
		case 'rename-profile':
			return renameProfile(state, command.id, command.name);
		case 'duplicate-profile':
			return duplicateProfile(state, command.id);
		case 'delete-profile':
			return deleteProfile(state, command.id);
		case 'update-globals':
			return updateGlobals(state, command.patch);
		case 'set-global-default':
			return setGlobalDefault(state, command.profileId);
		case 'set-game-default':
			return setGameDefault(state, command.productId, command.profileId);
		case 'clear-game-default':
			return clearGameDefault(state, command.productId);
		case 'clear-all-game-defaults':
			return clearAllGameDefaults(state);
		case 'remove-seen-game':
			return removeSeenGame(state, command.productId);
		case 'observe-seen-game':
			return observeSeenGame(state, command.productId, command.observation);
		default: {
			const unknownCommand: never = command;
			throw new Error(`Unknown profiles mutation: ${String(unknownCommand)}`);
		}
	}
}

/**
 * Migrate a flat legacy Config into a ProfilesState: split the global fields
 * (enabled, locale, toggleCombo, helpCombo) out into `globals`, and carry the
 * per-profile fields (bindings + aim + invertY + lockPointerOnClick) into a
 * single "Default" profile set as the global default. Empty gameDefaults /
 * seenGames. The raw config is cleaned through `normalizeConfig` first, so this
 * cannot lose or corrupt binds/aim.
 */
export function migrateLegacyConfig(rawConfig: unknown): ProfilesState {
	const cfg = normalizeConfig(rawConfig);
	const now = Date.now();
	const profile: Profile = {
		id: genId(),
		name: 'Default',
		bindings: cfg.bindings,
		sensitivity: cfg.sensitivity,
		smoothing: cfg.smoothing,
		aimMin: cfg.aimMin,
		aimCurve: cfg.aimCurve,
		invertY: cfg.invertY,
		lockPointerOnClick: cfg.lockPointerOnClick,
		mouseLStickInput: cfg.mouseLStickInput,
		mouseLStickMode: cfg.mouseLStickMode,
		createdAt: now,
		updatedAt: now,
	};
	return normalizeProfilesState({
		version: SCHEMA_VERSION,
		profiles: [profile],
		globalDefaultProfileId: profile.id,
		gameDefaults: {},
		seenGames: {},
		globals: {
			enabled: cfg.enabled,
			...(cfg.showHud ? {} : { showHud: false }),
			locale: cfg.locale,
			toggleCombo: cfg.toggleCombo,
			helpCombo: cfg.helpCombo,
		},
	});
}

/**
 * Validate a draft profile against draft globals at SAVE time (plan §6.2).
 * Returns typed issues for the two save-time concerns:
 *
 *   - 'global-collision' (BLOCKING): an inputId in the profile equals a global
 *     combo's `code` AND every modifier required by that combo is reachable via
 *     a binding/activation in the same profile (so an unmodified shortcut always
 *     collides, while a modified shortcut like `Shift+F9` collides when both
 *     `F9` and `ShiftLeft`/`ShiftRight` are bound). Mouse/Wheel input ids can
 *     never equal a keyboard combo code, so they're naturally excluded.
 *     One issue per offending combo (`comboKind: 'toggle' | 'help'`).
 *
 *   - 'unmapped' (BLOCKING): a controller action in the registry has no input
 *     bound to it in the draft. Every action needs coverage before profile save.
 *
 * NOTE: the third kind, 'in-profile', is NOT produced here. It is an EDIT-time
 * concern surfaced by `inProfileConflict` when the user assigns one inputId that
 * is already bound to a different action. Save-Global cross-profile validation is
 * the caller's job (loop the profiles, call this per-profile); the function only
 * needs the two drafts.
 */
export function validateBindPlan(draftGlobals: Globals, draftProfile: Profile): BindIssue[] {
	const issues: BindIssue[] = [];
	const profileInputs = profileInputSet(draftProfile.bindings, draftProfile.mouseLStickInput);

	// Global-shortcut collisions (blocking). Single source of truth: globalCollisions.
	// Controller bindings and mouse→LStick activation share the same reachability rule.
	for (const inputId of Object.keys(draftProfile.bindings)) {
		for (const comboKind of globalCollisions(draftGlobals, inputId, profileInputs)) {
			issues.push({ kind: 'global-collision', inputId, comboKind });
		}
	}
	if (draftProfile.mouseLStickInput) {
		for (const comboKind of globalCollisions(
			draftGlobals,
			draftProfile.mouseLStickInput,
			profileInputs,
		)) {
			issues.push({
				kind: 'global-collision',
				inputId: draftProfile.mouseLStickInput,
				comboKind,
			});
		}
	}

	// Unmapped registry actions (blocking coverage requirement).
	const bound = new Set<string>();
	for (const action of Object.values(draftProfile.bindings)) bound.add(actionKey(action));
	for (const entry of CONTROLLER_ACTIONS) {
		const key = actionKey(entry.action);
		if (!bound.has(key)) issues.push({ kind: 'unmapped', actionKey: key });
	}

	return issues;
}

/**
 * EDIT-time helper for the in-profile reuse case (plan §6.2 rule 1): when the
 * user assigns `inputId` to `newActionKey`, report the currently-bound action if
 * `inputId` is already bound to a DIFFERENT action (so the UI can confirm the
 * reassignment), else null (the input is free or already drives this action).
 */
export function profileInputSet(
	bindings: Record<string, unknown>,
	mouseLStickInput?: unknown,
): Set<string> {
	const inputs = new Set(Object.keys(bindings));
	if (typeof mouseLStickInput === 'string' && mouseLStickInput) inputs.add(mouseLStickInput);
	return inputs;
}

function isUnmodifiedCombo(combo: Combo): boolean {
	return !combo.ctrl && !combo.alt && !combo.shift && !combo.meta;
}

function hasAnyInput(set: ReadonlySet<string>, left: string, right: string): boolean {
	return set.has(left) || set.has(right);
}

function comboModifiersReachable(combo: Combo, boundInputs: ReadonlySet<string>): boolean {
	if (combo.ctrl && !hasAnyInput(boundInputs, 'ControlLeft', 'ControlRight')) return false;
	if (combo.alt && !hasAnyInput(boundInputs, 'AltLeft', 'AltRight')) return false;
	if (combo.shift && !hasAnyInput(boundInputs, 'ShiftLeft', 'ShiftRight')) return false;
	if (combo.meta && !hasAnyInput(boundInputs, 'MetaLeft', 'MetaRight')) return false;
	return true;
}

function comboCollidesWithInput(
	combo: Combo,
	inputId: string,
	boundInputs?: ReadonlySet<string>,
): boolean {
	if (inputId !== combo.code) return false;
	if (isUnmodifiedCombo(combo)) return true;
	if (!boundInputs) return false;
	return comboModifiersReachable(combo, boundInputs);
}

/**
 * Return every global shortcut (`toggle` and/or `help`) whose `code` matches
 * `inputId` and whose modifier keys (if any) are also bound in `profileInputs`.
 */
export function globalCollisions(
	globals: Globals,
	inputId: string,
	profileInputs?: Iterable<string>,
): GlobalCollisionKind[] {
	const boundSet =
		profileInputs === undefined
			? undefined
			: profileInputs instanceof Set
				? (profileInputs as ReadonlySet<string>)
				: new Set(profileInputs);
	const hits: GlobalCollisionKind[] = [];
	if (comboCollidesWithInput(globals.toggleCombo, inputId, boundSet)) hits.push('toggle');
	if (comboCollidesWithInput(globals.helpCombo, inputId, boundSet)) hits.push('help');
	return hits;
}

/**
 * The ONE rule for a global-shortcut collision, shared by `validateBindPlan`
 * (profiles.ts), the options editor's `commitBinding` (SettingsPage), and the
 * import paths (`bundleFromImport` + single-profile `applyConfigToDraft`).
 * Returns `'toggle'`, `'help'`, `'both'` (when both collide), or `null`.
 */
export function globalCollision(
	globals: Globals,
	inputId: string,
	profileInputs?: Iterable<string>,
): GlobalCollisionResult {
	const hits = globalCollisions(globals, inputId, profileInputs);
	if (hits.length === 2) return 'both';
	return hits[0] ?? null;
}

export function inProfileConflict(
	bindings: Bindings,
	inputId: string,
	newActionKey: string,
): { currentActionKey: string } | null {
	if (!Object.hasOwn(bindings, inputId)) return null;
	const current = bindings[inputId];
	if (current == null) return null;
	const currentActionKey = actionKey(current);
	return currentActionKey !== newActionKey ? { currentActionKey } : null;
}
