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

export interface SliderPatchCanceller {
	cancel(key: string): void;
	cancelWhere(predicate: (key: string, value: QueuedProfilePatch) => boolean): void;
}

/** Drop and cancel all pending slider patches targeting `profileId` (e.g. before reset). */
export function cancelPendingSliderPatchesForProfile(
	pendingSliderPatches: Map<string, QueuedProfilePatch>,
	dispatcher: SliderPatchCanceller,
	profileId: string,
): QueuedProfilePatch[] {
	const cancelled: QueuedProfilePatch[] = [];
	for (const [key, entry] of [...pendingSliderPatches.entries()]) {
		if (entry.profileId === profileId) {
			pendingSliderPatches.delete(key);
			dispatcher.cancel(key);
			cancelled.push(entry);
		}
	}
	dispatcher.cancelWhere((_key, entry) => entry.profileId === profileId);
	return cancelled;
}

/** Prune pending slider patches and cancel their timers when their target profile was deleted. */
export function pruneDeletedPendingSliderPatches(
	state: ProfilesState,
	pendingSliderPatches: Map<string, QueuedProfilePatch>,
	dispatcher: SliderPatchCanceller,
): QueuedProfilePatch[] {
	const liveIds = new Set(state.profiles.map((profile) => profile.id));
	const dropped: QueuedProfilePatch[] = [];
	for (const [key, entry] of [...pendingSliderPatches.entries()]) {
		if (!liveIds.has(entry.profileId)) {
			pendingSliderPatches.delete(key);
			dispatcher.cancel(key);
			dropped.push(entry);
		}
	}
	dispatcher.cancelWhere((_key, entry) => !liveIds.has(entry.profileId));
	return dropped;
}

/** Coalescer group for one profile's slider field. */
export function sliderPatchKey(profileId: string, field: string): string {
	return `${profileId}:${field}`;
}

/**
 * Cancel the pending slider patch for one profile field, so a stale trailing
 * slider value cannot land after a value typed into the matching number input.
 */
export function cancelPendingSliderPatch(
	pendingSliderPatches: Map<string, QueuedProfilePatch>,
	dispatcher: Pick<SliderPatchCanceller, 'cancel'>,
	profileId: string,
	field: string,
): QueuedProfilePatch | undefined {
	const key = sliderPatchKey(profileId, field);
	const entry = pendingSliderPatches.get(key);
	pendingSliderPatches.delete(key);
	dispatcher.cancel(key);
	return entry;
}
