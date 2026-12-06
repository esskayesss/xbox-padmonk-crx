import { describe, expect, it } from 'vitest';
import { normalizeProfilesState, type Globals } from '../src/core/profiles';
import {
	applyBindingDelta,
	bindingDelta,
	globalsPatch,
	hasPatch,
	profilePatch,
	rebaseGlobalsDraft,
	rebaseProfileDraft,
} from '../src/options/settings-drafts';

describe('settings draft patches', () => {
	it('sends only fields changed from committed base, preserving concurrent fields', () => {
		const base = normalizeProfilesState(undefined);
		const draftGlobals = structuredClone(base.globals);
		draftGlobals.enabled = !base.globals.enabled;
		expect(globalsPatch(base.globals, draftGlobals)).toEqual({ enabled: draftGlobals.enabled });

		const draftProfile = structuredClone(base.profiles[0]);
		draftProfile.sensitivity = base.profiles[0].sensitivity + 0.001;
		expect(profilePatch(base.profiles[0], draftProfile)).toEqual({
			sensitivity: draftProfile.sensitivity,
		});
	});

	it('rebases per-input binding changes and explicit deletion onto fresh authority', () => {
		const state = normalizeProfilesState(undefined);
		const oldBase = structuredClone(state.profiles[0]);
		const inputId = Object.keys(oldBase.bindings)[0];
		const externalId = 'KeyQ';
		const draft = structuredClone(oldBase);
		delete draft.bindings[inputId];
		const fresh = structuredClone(oldBase);
		fresh.bindings[externalId] = { t: 'b', i: 1 };

		const delta = bindingDelta(oldBase.bindings, draft.bindings);
		expect(delta[inputId]).toBeNull();
		expect(applyBindingDelta(fresh.bindings, delta)).toMatchObject({
			[externalId]: { t: 'b', i: 1 },
		});
		const rebased = rebaseProfileDraft(oldBase, draft, fresh);
		expect(rebased.draft.bindings[inputId]).toBeUndefined();
		expect(rebased.draft.bindings[externalId]).toEqual({ t: 'b', i: 1 });
	});

	it('rebases post-submit binding deletion without staging concurrent authority binding', () => {
		const state = normalizeProfilesState(undefined);
		const base = structuredClone(state.profiles[0]);
		const submittedDraft = structuredClone(base);
		submittedDraft.sensitivity += 0.001;
		const draft = structuredClone(submittedDraft);
		const bindingId = Object.keys(draft.bindings)[0];
		delete draft.bindings[bindingId]; // local edit while submitted change is saving
		const externalId = 'ExternalBinding';
		const authority = structuredClone(submittedDraft);
		authority.bindings[externalId] = { t: 'b', i: 1 }; // concurrent authority change

		const settled = rebaseProfileDraft(submittedDraft, draft, authority);

		expect(settled.dirty).toBe(true);
		expect(settled.draft.bindings[externalId]).toEqual({ t: 'b', i: 1 });
		expect(profilePatch(settled.base, settled.draft)).toEqual({});
		expect(bindingDelta(settled.base.bindings, settled.draft.bindings)).toEqual({
			[bindingId]: null,
		});
	});

	it('rebases dirty sensitivity onto external smoothing without overwriting it', () => {
		const state = normalizeProfilesState(undefined);
		const oldBase = structuredClone(state.profiles[0]);
		const draft = structuredClone(oldBase);
		draft.sensitivity += 0.001;
		const fresh = structuredClone(oldBase);
		fresh.smoothing = 0.3;

		const rebased = rebaseProfileDraft(oldBase, draft, fresh);
		expect(rebased.base.smoothing).toBe(0.3);
		expect(rebased.draft).toMatchObject({ sensitivity: draft.sensitivity, smoothing: 0.3 });
		expect(rebased.dirty).toBe(true);
	});

	it('rebases post-submit global edit onto unrelated authority change', () => {
		const state = normalizeProfilesState(undefined);
		const base = structuredClone(state.globals);
		const draft: Globals = {
			...base,
			enabled: !base.enabled, // submitted change
			locale: base.locale === 'en' ? 'hi' : 'en', // local edit while saving
		};
		const authority: Globals = {
			...base,
			enabled: draft.enabled,
			helpCombo: { code: 'KeyZ', ctrl: true, alt: false, shift: false, meta: false },
		};

		const submittedDraft = {
			...base,
			enabled: draft.enabled,
		};
		const settled = rebaseGlobalsDraft(submittedDraft, draft, authority);

		expect(settled.dirty).toBe(true);
		expect(settled.draft).toMatchObject({ locale: draft.locale, helpCombo: authority.helpCombo });
		expect(globalsPatch(settled.base, settled.draft)).toEqual({ locale: draft.locale });
	});

	it('rebases post-submit binding undos without staging unrelated authority bindings', () => {
		const state = normalizeProfilesState(undefined);
		const base = structuredClone(state.profiles[0]);
		const deletedId = Object.keys(base.bindings)[0];
		const addedId = 'AddedBinding';
		const submittedDraft = structuredClone(base);
		submittedDraft.bindings[addedId] = { t: 'b', i: 2 };
		delete submittedDraft.bindings[deletedId];
		const draft = structuredClone(base); // user undoes both edits while save is pending
		const externalId = 'ExternalBinding';
		const authority = structuredClone(submittedDraft);
		authority.bindings[externalId] = { t: 'b', i: 1 };

		const settled = rebaseProfileDraft(submittedDraft, draft, authority);

		expect(settled.base.bindings[externalId]).toEqual({ t: 'b', i: 1 });
		expect(settled.draft.bindings).toEqual({
			...base.bindings,
			[externalId]: { t: 'b', i: 1 },
		});
		expect(bindingDelta(settled.base.bindings, settled.draft.bindings)).toEqual({
			[addedId]: null,
			[deletedId]: base.bindings[deletedId],
		});
	});

	it('diffs and rebases showHud toggles accurately across omitted true and explicit false', () => {
		const state = normalizeProfilesState(undefined);
		const base = structuredClone(state.globals); // showHud omitted (true)
		expect(globalsPatch(base, { ...base, showHud: true })).toEqual({});
		expect(globalsPatch(base, { ...base, showHud: false })).toEqual({ showHud: false });

		const hiddenBase: Globals = { ...base, showHud: false };
		expect(globalsPatch(hiddenBase, { ...hiddenBase, showHud: undefined })).toEqual({
			showHud: true,
		});

		const rebased = rebaseGlobalsDraft(
			base,
			{ ...base, showHud: false },
			{ ...base, enabled: false },
		);
		expect(rebased.dirty).toBe(true);
		expect(rebased.draft.enabled).toBe(false);
		expect(rebased.draft.showHud).toBe(false);
	});

	it('clears globals dirty patch when edits are reverted to committed base', () => {
		const base = normalizeProfilesState(undefined);
		const editedGlobals: Globals = { ...base.globals, enabled: !base.globals.enabled };
		expect(hasPatch(globalsPatch(base.globals, editedGlobals))).toBe(true);
		const revertedGlobals: Globals = { ...editedGlobals, enabled: base.globals.enabled };
		expect(hasPatch(globalsPatch(base.globals, revertedGlobals))).toBe(false);
	});

	it('settles a save with no later edits as clean committed authority', () => {
		const state = normalizeProfilesState(undefined);
		const base = structuredClone(state.profiles[0]);
		const submittedDraft = { ...structuredClone(base), sensitivity: base.sensitivity + 0.001 };
		const authority = { ...structuredClone(submittedDraft), smoothing: 0.3 };

		const settled = rebaseProfileDraft(submittedDraft, submittedDraft, authority);

		expect(settled.dirty).toBe(false);
		expect(settled.draft).toEqual(authority);
		expect(settled.base).toEqual(authority);
	});

	it('tracks and rebases custom unlockCombo additions and resets (null)', () => {
		const custom = { code: 'F8', ctrl: false, alt: false, shift: true, meta: false };
		const base = normalizeProfilesState(undefined).globals;
		const added: Globals = { ...base, unlockCombo: custom };
		expect(globalsPatch(base, added)).toEqual({ unlockCombo: custom });

		const cleared: Globals = { ...added };
		delete cleared.unlockCombo;
		expect(globalsPatch(added, cleared)).toEqual({ unlockCombo: null });

		const rebased = rebaseGlobalsDraft(added, cleared, { ...added, enabled: false });
		expect(rebased.dirty).toBe(true);
		expect('unlockCombo' in rebased.draft).toBe(false);
		expect(globalsPatch(rebased.base, rebased.draft)).toEqual({ unlockCombo: null });
	});
});
