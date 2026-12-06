import {
	globalCollisions,
	profileInputSet,
	validateBindPlan,
	type BindIssue,
	type GlobalCollisionKind,
	type Globals,
	type Profile,
} from '../core/profiles';

export type ComboKinds = readonly GlobalCollisionKind[];

/**
 * Edit-time global-shortcut warning for adding `inputId` to `profile`. Checks
 * every given globals (durable and unsaved draft: either may be live at save),
 * including already-bound shortcut codes whose modifiers `inputId` makes reachable.
 */
export function editGlobalCollision(
	globalsList: readonly Globals[],
	profile: Pick<Profile, 'bindings' | 'mouseLStickInput'>,
	inputId: string,
): ComboKinds | null {
	const inputs = profileInputSet(profile.bindings, profile.mouseLStickInput);
	inputs.add(inputId);
	const candidates = new Set([inputId]);
	for (const g of globalsList) {
		for (const code of [g.toggleCombo.code, g.helpCombo.code, g.unlockCombo?.code]) {
			if (code && inputs.has(code)) candidates.add(code);
		}
	}
	const hits = new Set<GlobalCollisionKind>();
	for (const candidate of candidates) {
		for (const g of globalsList) {
			for (const kind of globalCollisions(g, candidate, inputs)) hits.add(kind);
		}
	}
	return hits.size > 0 ? [...hits] : null;
}

/** Save-time: first input of `profile` colliding with `globals`, collecting all hit kinds. */
export function firstGlobalCollision(
	globals: Globals,
	profile: Profile,
): { inputId: string; comboKinds: ComboKinds } | null {
	const hits = validateBindPlan(globals, profile).filter(
		(issue): issue is Extract<BindIssue, { kind: 'global-collision' }> =>
			issue.kind === 'global-collision',
	);
	const first = hits[0];
	if (!first) return null;
	const kinds = new Set(hits.filter((h) => h.inputId === first.inputId).map((h) => h.comboKind));
	return { inputId: first.inputId, comboKinds: [...kinds] };
}
