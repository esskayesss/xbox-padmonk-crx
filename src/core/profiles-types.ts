// Durable profile-store shapes. Pure types + schema constants only.

import type { Locale } from '../paraglide/runtime.js';
import type { GameImageKind, GameSurface } from './game-surfaces';
import type { Action, Bindings, Combo } from './types';

/** Schema marker persisted with the store; bump on a breaking shape change. */
export const SCHEMA_VERSION = 2;

/** Upper bound on a profile name (single line, trimmed, deduped). */
export const MAX_NAME_LEN = 40;

/** A named bundle of binds + per-profile aim/behavior. */
export interface Profile {
	/** Stable, unique, non-empty id (generated when missing). */
	id: string;
	/** Display name: trimmed, single-line, non-empty, <= MAX_NAME_LEN, unique. */
	name: string;
	bindings: Bindings;
	sensitivity: number;
	verticalScale: number;
	smoothing: number;
	aimMin: number;
	aimCurve: number;
	invertY: boolean;
	lockPointerOnClick: boolean;
	rawMouseInput: boolean;
	/** Optional activation input for temporary mouse→left-stick mode. */
	mouseLStickInput: string | null;
	/** Hold while pressed, or toggle latch on fresh non-repeat press. */
	mouseLStickMode: 'hold' | 'toggle';
	createdAt: number;
	updatedAt: number;
}

/** Per-profile fields (everything except identity and timestamps). */
export type ProfileFields = Pick<
	Profile,
	| 'bindings'
	| 'sensitivity'
	| 'verticalScale'
	| 'smoothing'
	| 'aimMin'
	| 'aimCurve'
	| 'invertY'
	| 'lockPointerOnClick'
	| 'rawMouseInput'
	| 'mouseLStickInput'
	| 'mouseLStickMode'
>;

/** Settings that are global, not per-profile. */
export interface Globals {
	enabled: boolean;
	/** Omitted when true (canonical backward-compat with v1.0.x stored/sync shapes); false when hidden. */
	showHud?: boolean;
	locale: Locale;
	toggleCombo: Combo;
	helpCombo: Combo;
	/** Omitted when using browser-aware default (Esc with Keyboard Lock, Shift+F8 otherwise). */
	unlockCombo?: Combo;
}

/** Patch payload for update-globals; `null` clears unlockCombo back to auto default. */
export type GlobalsPatch = Omit<Partial<Globals>, 'unlockCombo'> & { unlockCombo?: Combo | null };

/** Fields a narrow profile update may change. Identity and timestamps stay owned by core. */
export type ProfilePatch = Partial<Pick<Profile, 'name' | keyof ProfileFields>>;

/** A label registry entry: the human title last seen for a product id. */
export interface SeenGame {
	name: string;
	slug: string;
	/** Last-seen timestamp (ms epoch); finite. */
	lastSeen: number;
	/** Best-effort Microsoft Store catalog art URL. Purely cosmetic. */
	imageUrl?: string;
	/** Xbox page surface where metadata was last observed. */
	surface?: GameSurface;
	/** Whether imageUrl was classified as poster, square tile, or hero art. */
	imageKind?: GameImageKind;
	/** Locale segment from www.xbox.com/play routes when known (e.g. en-US). */
	locale?: string;
}

/**
 * One partial page observation of a game. Observations never carry a stale
 * whole record, so concurrent captures cannot erase each other's fields.
 */
export interface SeenGameObservation {
	name?: string;
	slug?: string;
	imageUrl?: string;
	surface?: GameSurface;
	imageKind?: GameImageKind;
	locale?: string;
	/** True only for first observation of this product in one route visit. */
	touchLastSeen: boolean;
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
	globals: Globals;
}

/** Narrow binding mutation: each input writes an Action or null to delete it. */
export type BindingDelta = Record<string, Action | null>;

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
	| { type: 'update-globals'; patch: GlobalsPatch }
	| { type: 'set-global-default'; profileId: string }
	| { type: 'set-game-default'; productId: string; profileId: string }
	| { type: 'clear-game-default'; productId: string }
	| { type: 'clear-all-game-defaults' }
	| { type: 'remove-seen-game'; productId: string }
	| { type: 'observe-seen-game'; productId: string; observation: SeenGameObservation };
