import type { BindingDelta, Globals, GlobalsPatch, Profile, ProfilePatch } from '../core/profiles';
import type { Bindings } from '../core/types';

const GLOBAL_KEYS = [
	'enabled',
	'showHud',
	'locale',
	'toggleCombo',
	'helpCombo',
	'unlockCombo',
] as const;
const PROFILE_KEYS = [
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
] as const;

function same(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

/** Only values intentionally changed from committed base reach worker. */
export function globalsPatch(base: Globals, draft: Globals): GlobalsPatch {
	const patch: GlobalsPatch = {};
	for (const key of GLOBAL_KEYS) {
		if (key === 'showHud') {
			const baseVal = base.showHud ?? true;
			const draftVal = draft.showHud ?? true;
			if (baseVal !== draftVal) patch.showHud = draftVal;
			continue;
		}
		if (key === 'unlockCombo') {
			const baseVal = base.unlockCombo ?? null;
			const draftVal = draft.unlockCombo ?? null;
			if (!same(baseVal, draftVal)) {
				patch.unlockCombo = draftVal ? structuredClone(draftVal) : null;
			}
			continue;
		}
		if (!same(base[key], draft[key])) Object.assign(patch, { [key]: structuredClone(draft[key]) });
	}
	return patch;
}

/** Only editable profile values changed from committed base reach worker. */
export function profilePatch(base: Profile, draft: Profile): ProfilePatch {
	const patch: ProfilePatch = {};
	for (const key of PROFILE_KEYS) {
		if (!same(base[key], draft[key])) Object.assign(patch, { [key]: structuredClone(draft[key]) });
	}
	return patch;
}

export function hasPatch(patch: object): boolean {
	return Object.keys(patch).length > 0;
}

/** Per-input changes; null explicitly removes a binding. */
export function bindingDelta(base: Bindings, draft: Bindings): BindingDelta {
	const delta: BindingDelta = {};
	for (const inputId of new Set([...Object.keys(base), ...Object.keys(draft)])) {
		if (same(base[inputId], draft[inputId])) continue;
		delta[inputId] = draft[inputId] ? structuredClone(draft[inputId]) : null;
	}
	return delta;
}

export function hasBindingDelta(delta: BindingDelta): boolean {
	return Object.keys(delta).length > 0;
}

/** True when editable profile fields or individual bindings differ from base. */
export function hasProfileDraftChanges(base: Profile, draft: Profile): boolean {
	return (
		hasPatch(profilePatch(base, draft)) ||
		hasBindingDelta(bindingDelta(base.bindings, draft.bindings))
	);
}

export function applyBindingDelta(bindings: Bindings, delta: BindingDelta): Bindings {
	const next = structuredClone(bindings);
	for (const [inputId, action] of Object.entries(delta)) {
		if (action) next[inputId] = structuredClone(action);
		else delete next[inputId];
	}
	return next;
}

/**
 * Move a dirty globals draft onto fresh authority without overwriting external
 * fields the editor did not change.
 */
export function rebaseGlobalsDraft(
	oldBase: Globals,
	draft: Globals,
	freshAuthority: Globals,
): { base: Globals; draft: Globals; dirty: boolean } {
	const delta = globalsPatch(oldBase, draft);
	const base = structuredClone(freshAuthority);
	const { unlockCombo: unlockDelta, ...restDelta } = structuredClone(delta);
	const nextDraft: Globals = { ...base, ...restDelta };
	if (unlockDelta === null) delete nextDraft.unlockCombo;
	else if (unlockDelta !== undefined) nextDraft.unlockCombo = unlockDelta;
	return { base, draft: nextDraft, dirty: hasPatch(globalsPatch(base, nextDraft)) };
}

/** Same three-way rebase for editable profile fields; fresh metadata/name wins. */
export function rebaseProfileDraft(
	oldBase: Profile,
	draft: Profile,
	freshAuthority: Profile,
): { base: Profile; draft: Profile; dirty: boolean } {
	const delta = profilePatch(oldBase, draft);
	const bindings = bindingDelta(oldBase.bindings, draft.bindings);
	const base = structuredClone(freshAuthority);
	const nextDraft = {
		...base,
		...structuredClone(delta),
		bindings: applyBindingDelta(base.bindings, bindings),
	};
	return { base, draft: nextDraft, dirty: hasProfileDraftChanges(base, nextDraft) };
}
