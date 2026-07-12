import { describe, expect, it } from 'vitest';
import { normalizeProfilesState, createProfile, addProfile } from '../src/core/profiles';
import { reapplyLiveProfilePatches, resolveLiveProfileId } from '../src/popup/pending-patches';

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
});
