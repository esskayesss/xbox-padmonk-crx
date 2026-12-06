import { describe, expect, it, vi } from 'vitest';
import { normalizeProfilesState, createProfile, addProfile } from '../src/core/profiles';
import {
	CoalescedMutationDispatcher,
	type CoalescingClock,
} from '../src/popup/coalesced-mutation-dispatch';
import {
	cancelPendingSliderPatch,
	cancelPendingSliderPatchesForProfile,
	pruneDeletedPendingSliderPatches,
	reapplyLiveProfilePatches,
	resolveLiveProfileId,
	sliderPatchKey,
	type QueuedProfilePatch,
} from '../src/popup/pending-patches';

function fakeClock(): { clock: CoalescingClock; runAll(): void } {
	let next = 1;
	const callbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
	return {
		clock: {
			set(callback) {
				const handle = next++ as unknown as ReturnType<typeof setTimeout>;
				callbacks.set(handle, callback);
				return handle;
			},
			clear(handle) {
				callbacks.delete(handle);
			},
		},
		runAll() {
			for (const callback of [...callbacks.values()]) callback();
		},
	};
}

describe('popup pending profile patches', () => {
	it('reapplies every already-dispatched profile patch over authority events', () => {
		const base = addProfile(normalizeProfilesState(undefined), createProfile('Second'));
		const [first, second] = base.profiles;
		const authority = structuredClone(base);
		authority.profiles[0].smoothing = 0.2;
		const reapplied = reapplyLiveProfilePatches(authority, [
			{ profileId: first.id, patch: { sensitivity: 0.02 } },
			{ profileId: second.id, patch: { invertY: true } },
		]);
		expect(reapplied.state.profiles.find((p) => p.id === first.id)).toMatchObject({
			sensitivity: 0.02,
			smoothing: 0.2,
		});
		expect(reapplied.state.profiles.find((p) => p.id === second.id)?.invertY).toBe(true);
	});

	it('drops deleted targets, preserves live queue entries, and resolves active profile live', () => {
		const base = addProfile(normalizeProfilesState(undefined), createProfile('Second'));
		const [first, second] = base.profiles;
		const authority = { ...base, profiles: [first], globalDefaultProfileId: first.id };
		const reconciled = reapplyLiveProfilePatches(authority, [
			{ profileId: second.id, patch: { invertY: true } },
			{ profileId: first.id, patch: { sensitivity: 0.02 } },
		]);

		expect(reconciled.dropped).toEqual([{ profileId: second.id, patch: { invertY: true } }]);
		expect(reconciled.patches).toEqual([{ profileId: first.id, patch: { sensitivity: 0.02 } }]);
		expect(reconciled.state.profiles[0].sensitivity).toBe(0.02);
		expect(resolveLiveProfileId(authority, second.id)).toBe(first.id);
	});

	it('cancels pending slider patches for reset profile without cancelling other profiles', () => {
		const { clock, runAll } = fakeClock();
		const send = vi.fn();
		const pending = new Map<string, QueuedProfilePatch>();
		const dispatcher = new CoalescedMutationDispatcher<string, QueuedProfilePatch>(
			(key, entry) => {
				pending.delete(key);
				send(entry);
			},
			80,
			clock,
		);

		const p1: QueuedProfilePatch = { profileId: 'a', patch: { sensitivity: 0.04 } };
		const p2: QueuedProfilePatch = { profileId: 'b', patch: { smoothing: 0.5 } };
		pending.set('a:sensitivity', p1);
		dispatcher.schedule('a:sensitivity', p1);
		pending.set('b:smoothing', p2);
		dispatcher.schedule('b:smoothing', p2);

		const cancelled = cancelPendingSliderPatchesForProfile(pending, dispatcher, 'a');
		expect(cancelled).toEqual([p1]);
		expect([...pending.keys()]).toEqual(['b:smoothing']);

		runAll();
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(p2);
	});

	it('prunes and cancels pending slider patches when their target profile is deleted', () => {
		const base = addProfile(normalizeProfilesState(undefined), createProfile('Second'));
		const [first, second] = base.profiles;
		const authority = { ...base, profiles: [first], globalDefaultProfileId: first.id };
		const { clock, runAll } = fakeClock();
		const send = vi.fn();
		const pending = new Map<string, QueuedProfilePatch>();
		const dispatcher = new CoalescedMutationDispatcher<string, QueuedProfilePatch>(
			(key, entry) => {
				pending.delete(key);
				send(entry);
			},
			80,
			clock,
		);

		const stale: QueuedProfilePatch = { profileId: second.id, patch: { sensitivity: 0.03 } };
		const live: QueuedProfilePatch = { profileId: first.id, patch: { aimMin: 0.2 } };
		pending.set(`${second.id}:sensitivity`, stale);
		dispatcher.schedule(`${second.id}:sensitivity`, stale);
		pending.set(`${first.id}:aimMin`, live);
		dispatcher.schedule(`${first.id}:aimMin`, live);

		const dropped = pruneDeletedPendingSliderPatches(authority, pending, dispatcher);
		expect(dropped).toEqual([stale]);
		expect([...pending.keys()]).toEqual([`${first.id}:aimMin`]);

		runAll();
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(live);
	});

	it('cancels only the pending slider patch for the typed field', () => {
		const { clock, runAll } = fakeClock();
		const send = vi.fn();
		const pending = new Map<string, QueuedProfilePatch>();
		const dispatcher = new CoalescedMutationDispatcher<string, QueuedProfilePatch>(
			(key, entry) => {
				pending.delete(key);
				send(entry);
			},
			80,
			clock,
		);
		const typed: QueuedProfilePatch = { profileId: 'a', patch: { sensitivity: 0.04 } };
		const other: QueuedProfilePatch = { profileId: 'a', patch: { smoothing: 0.3 } };
		for (const entry of [typed, other]) {
			const key = sliderPatchKey(entry.profileId, Object.keys(entry.patch)[0]);
			pending.set(key, entry);
			dispatcher.schedule(key, entry);
		}

		expect(cancelPendingSliderPatch(pending, dispatcher, 'a', 'sensitivity')).toBe(typed);
		expect([...pending.keys()]).toEqual(['a:smoothing']);
		expect(cancelPendingSliderPatch(pending, dispatcher, 'a', 'sensitivity')).toBeUndefined();

		runAll();
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(other);
	});
});
