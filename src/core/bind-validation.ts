// Binding validation: global-shortcut collisions, unmapped coverage, and
// in-profile reuse. Pure logic shared by Options, import, and core.

import { CONTROLLER_ACTIONS, actionKey } from './controller-actions';
import type { Globals, Profile } from './profiles-types';
import type { Bindings, Combo } from './types';

export type GlobalCollisionKind = 'toggle' | 'help' | 'unlock';
export type GlobalCollisionResult = 'toggle' | 'help' | 'unlock' | 'both' | null;

/**
 * A typed binding issue.
 *   - 'global-collision': blocking at save time.
 *   - 'unmapped':         blocking coverage requirement at save time.
 *   - 'in-profile':       produced at EDIT time by `inProfileConflict`.
 */
export type BindIssue =
	| { kind: 'global-collision'; inputId: string; comboKind: GlobalCollisionKind }
	| { kind: 'unmapped'; actionKey: string }
	| { kind: 'in-profile'; inputId: string; currentActionKey: string };

export type BindIssueKind = BindIssue['kind'];

/** Every input a profile occupies: bindings plus its mouse→LStick activation. */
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
 * Every global shortcut (`toggle` and/or `help`) whose `code` matches `inputId`
 * and whose modifier keys (if any) are also bound in `profileInputs`.
 */
export function globalCollisions(
	globals: Pick<Globals, 'toggleCombo' | 'helpCombo' | 'unlockCombo'>,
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
	if (globals.unlockCombo && comboCollidesWithInput(globals.unlockCombo, inputId, boundSet))
		hits.push('unlock');
	return hits;
}

/** The ONE rule for a global-shortcut collision: 'toggle' | 'help' | 'unlock' | 'both' | null. */
export function globalCollision(
	globals: Pick<Globals, 'toggleCombo' | 'helpCombo' | 'unlockCombo'>,
	inputId: string,
	profileInputs?: Iterable<string>,
): GlobalCollisionResult {
	const hits = globalCollisions(globals, inputId, profileInputs);
	if (hits.length >= 2) return 'both';
	return hits[0] ?? null;
}

/**
 * Validate a draft profile against draft globals at SAVE time: blocking
 * global-shortcut collisions (bindings and mouse→LStick activation share one
 * reachability rule) plus unmapped registry actions.
 */
export function validateBindPlan(draftGlobals: Globals, draftProfile: Profile): BindIssue[] {
	const issues: BindIssue[] = [];
	const profileInputs = profileInputSet(draftProfile.bindings, draftProfile.mouseLStickInput);
	const inputs = [
		...Object.keys(draftProfile.bindings),
		...(draftProfile.mouseLStickInput ? [draftProfile.mouseLStickInput] : []),
	];
	for (const inputId of inputs) {
		for (const comboKind of globalCollisions(draftGlobals, inputId, profileInputs)) {
			issues.push({ kind: 'global-collision', inputId, comboKind });
		}
	}

	const bound = new Set(Object.values(draftProfile.bindings).map(actionKey));
	for (const entry of CONTROLLER_ACTIONS) {
		const key = actionKey(entry.action);
		if (!bound.has(key)) issues.push({ kind: 'unmapped', actionKey: key });
	}
	return issues;
}

/**
 * EDIT-time in-profile reuse: when assigning `inputId` to `newActionKey`, report
 * the currently-bound action if it differs, else null.
 */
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
