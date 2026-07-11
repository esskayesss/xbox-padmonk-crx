import {
	resolveProfileId,
	updateProfile,
	type ProfilePatch,
	type ProfilesState,
} from '../core/profiles';

export interface QueuedProfilePatch {
	profileId: string;
	patch: ProfilePatch;
}

export interface ReappliedProfilePatches {
	state: ProfilesState;
	patches: QueuedProfilePatch[];
	dropped: QueuedProfilePatch[];
}

/** Resolve a deleted active target to a live profile before accepting new input. */
export function resolveLiveProfileId(state: ProfilesState, profileId: string): string {
	return state.profiles.some((profile) => profile.id === profileId)
		? profileId
		: resolveProfileId(state, null, null);
}

/**
 * Reapply in-flight + queued optimistic changes after authority events/failures.
 * Patches for deleted profiles are terminal: drop them instead of retrying an
 * impossible target forever.
 */
export function reapplyLiveProfilePatches(
	state: ProfilesState,
	patches: readonly QueuedProfilePatch[],
): ReappliedProfilePatches {
	const kept: QueuedProfilePatch[] = [];
	const dropped: QueuedProfilePatch[] = [];
	let next = state;
	for (const entry of patches) {
		if (!next.profiles.some((profile) => profile.id === entry.profileId)) {
			dropped.push(entry);
			continue;
		}
		kept.push(entry);
		next = updateProfile(next, entry.profileId, entry.patch);
	}
	return { state: next, patches: kept, dropped };
}
