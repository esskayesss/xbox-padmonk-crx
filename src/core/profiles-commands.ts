// Pure ProfilesState mutators. Every mutator treats state as IMMUTABLE and
// returns either a freshly normalized state or the SAME reference when the
// command is a no-op, so the worker never bumps `revision` for nothing.

import { isSafeRecordKey } from './import-validation';
import {
	createProfile,
	normalizeGlobals,
	normalizeProfilesState,
	sameCanonicalJson,
} from './profiles-normalize';
import type {
	BindingDelta,
	GlobalsPatch,
	Profile,
	ProfilePatch,
	ProfilesMutationCommand,
	ProfilesState,
	SeenGameObservation,
} from './profiles-types';
import { mergeSeenGameObservation } from './seen-games';

/** Normalize `next`, returning `state` itself when nothing durable changed. */
function commit(state: ProfilesState, next: ProfilesState): ProfilesState {
	const normalized = normalizeProfilesState(next);
	return sameCanonicalJson(normalized, state) ? state : normalized;
}

/** Append a profile and re-normalize (dedupes id/name, keeps invariants). */
export function addProfile(state: ProfilesState, profile: Profile): ProfilesState {
	return normalizeProfilesState({ ...state, profiles: [...state.profiles, profile] });
}

/**
 * Patch one profile's mutable fields. Unknown ids and patches that normalize
 * to the current values return `state` unchanged (no updatedAt bump).
 */
export function updateProfile(
	state: ProfilesState,
	id: string,
	patch: ProfilePatch,
): ProfilesState {
	const target = state.profiles.find((p) => p.id === id);
	if (!target) return state;
	const unchanged = commit(state, {
		...state,
		profiles: state.profiles.map((p) => (p.id === id ? { ...p, ...patch } : p)),
	});
	if (unchanged === state) return state;
	const now = Date.now();
	return normalizeProfilesState({
		...state,
		profiles: state.profiles.map((p) => (p.id === id ? { ...p, ...patch, updatedAt: now } : p)),
	});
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

export function updateProfileBindings(
	state: ProfilesState,
	id: string,
	delta: BindingDelta,
): ProfilesState {
	return saveProfile(state, id, {}, delta);
}

export function renameProfile(state: ProfilesState, id: string, name: string): ProfilesState {
	return updateProfile(state, id, { name });
}

/** Duplicate with a fresh id, fresh timestamps, and the name "⟨name⟩ copy". */
export function duplicateProfile(state: ProfilesState, id: string): ProfilesState {
	const src = state.profiles.find((p) => p.id === id);
	if (!src) return state;
	return addProfile(state, createProfile(`${src.name} copy`, src));
}

/**
 * Delete a profile (never the last one). A deleted global default falls back to
 * the first remaining profile; game defaults pointing at it are pruned so those
 * games fall through to the global default.
 */
export function deleteProfile(state: ProfilesState, id: string): ProfilesState {
	if (state.profiles.length <= 1 || !state.profiles.some((p) => p.id === id)) return state;
	const remaining = state.profiles.filter((p) => p.id !== id);
	const gameDefaults = Object.fromEntries(
		Object.entries(state.gameDefaults).filter(([, profileId]) => profileId !== id),
	);
	return normalizeProfilesState({
		...state,
		profiles: remaining,
		globalDefaultProfileId:
			state.globalDefaultProfileId === id ? remaining[0].id : state.globalDefaultProfileId,
		gameDefaults,
	});
}

export function updateGlobals(state: ProfilesState, patch: GlobalsPatch): ProfilesState {
	return commit(state, { ...state, globals: normalizeGlobals({ ...state.globals, ...patch }) });
}

export function setGlobalDefault(state: ProfilesState, profileId: string): ProfilesState {
	if (!state.profiles.some((p) => p.id === profileId)) return state;
	return commit(state, { ...state, globalDefaultProfileId: profileId });
}

export function setGameDefault(
	state: ProfilesState,
	productId: string,
	profileId: string,
): ProfilesState {
	if (!isSafeRecordKey(productId) || !state.profiles.some((p) => p.id === profileId)) return state;
	return commit(state, {
		...state,
		gameDefaults: { ...state.gameDefaults, [productId]: profileId },
	});
}

export function clearGameDefault(state: ProfilesState, productId: string): ProfilesState {
	if (!isSafeRecordKey(productId) || !Object.hasOwn(state.gameDefaults, productId)) return state;
	const gameDefaults = { ...state.gameDefaults };
	delete gameDefaults[productId];
	return normalizeProfilesState({ ...state, gameDefaults });
}

export function clearAllGameDefaults(state: ProfilesState): ProfilesState {
	if (Object.keys(state.gameDefaults).length === 0) return state;
	return normalizeProfilesState({ ...state, gameDefaults: {} });
}

/** Remove a Mapping row and its per-game assignment in one transition. */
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
	const game = mergeSeenGameObservation(existing, observation, Date.now());
	return commit(state, { ...state, seenGames: { ...state.seenGames, [productId]: game } });
}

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
