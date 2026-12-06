import { describe, expect, it } from 'vitest';
import { CONTROLLER_ACTIONS, actionKey } from '../src/core/controller-actions';
import {
	globalCollision,
	globalCollisions,
	inProfileConflict,
	normalizeProfilesState,
	profileInputSet,
	validateBindPlan,
} from '../src/core/profiles';
import type { Globals, Profile, ProfilesState } from '../src/core/profiles';
import type { Bindings } from '../src/core/types';

function baseState(): ProfilesState {
	return normalizeProfilesState(undefined); // one fully-bound "Default", globals F8 / Shift+F9
}

function draftFrom(state: ProfilesState, bindings: Bindings): Profile {
	return { ...state.profiles[0], bindings };
}

describe('validateBindPlan global-collision', () => {
	it('flags an inputId equal to an unmodified toggle combo code (F8) as comboKind toggle', () => {
		const s = baseState();
		const globals: Globals = s.globals; // toggle F8 / help Shift+F9
		const draft = draftFrom(s, { ...s.profiles[0].bindings, F8: { t: 'b', i: 0 } });
		const issues = validateBindPlan(globals, draft);
		expect(issues).toContainEqual({ kind: 'global-collision', inputId: 'F8', comboKind: 'toggle' });
	});

	it('flags an inputId equal to an unmodified help combo code (F9) as comboKind help', () => {
		const s = baseState();
		const globals: Globals = {
			...s.globals,
			helpCombo: { code: 'F9', ctrl: false, alt: false, shift: false, meta: false },
		};
		const draft = draftFrom(s, { ...s.profiles[0].bindings, F9: { t: 'b', i: 1 } });
		const issues = validateBindPlan(globals, draft);
		expect(issues).toContainEqual({ kind: 'global-collision', inputId: 'F9', comboKind: 'help' });
	});

	it('collides a modified global combo ONLY when all its modifier keys are also bound in the profile', () => {
		const s = baseState();
		const globals: Globals = {
			...s.globals,
			toggleCombo: { code: 'KeyT', ctrl: true, alt: false, shift: true, meta: false },
			helpCombo: { code: 'F9', ctrl: false, alt: false, shift: true, meta: false },
		};

		// Without bound modifiers, modified shortcuts do not collide with bare keys.
		expect(globalCollision(globals, 'KeyT')).toBeNull();
		expect(globalCollision(globals, 'F9')).toBeNull();

		// Default bindings include ShiftLeft (L3), so Shift+F9 IS reachable and collides with F9.
		const defaultWithF9 = { ...s.profiles[0].bindings, F9: { t: 'b' as const, i: 1 } };
		expect(globalCollision(globals, 'F9', profileInputSet(defaultWithF9))).toBe('help');
		expect(validateBindPlan(globals, draftFrom(s, defaultWithF9))).toContainEqual({
			kind: 'global-collision',
			inputId: 'F9',
			comboKind: 'help',
		});

		// With ShiftLeft unbound (remapped to KeyV), Shift+F9 is NOT reachable via game binds.
		const noShift = { ...s.profiles[0].bindings };
		delete noShift.ShiftLeft;
		noShift.KeyV = { t: 'b', i: 10 };
		noShift.F9 = { t: 'b', i: 1 };
		expect(globalCollision(globals, 'F9', profileInputSet(noShift))).toBeNull();
		expect(
			validateBindPlan(globals, draftFrom(s, noShift)).some((i) => i.kind === 'global-collision'),
		).toBe(false);

		// Ctrl+Shift+KeyT collides when BOTH ControlLeft and ShiftLeft are bound, not with ShiftLeft alone.
		const withKeyTNoCtrl = { ...s.profiles[0].bindings };
		delete withKeyTNoCtrl.ControlLeft;
		withKeyTNoCtrl.KeyC = { t: 'b', i: 1 };
		withKeyTNoCtrl.KeyT = { t: 'b', i: 0 };
		expect(globalCollision(globals, 'KeyT', profileInputSet(withKeyTNoCtrl))).toBeNull();

		const withKeyTAndBothMods = { ...s.profiles[0].bindings, KeyT: { t: 'b' as const, i: 0 } };
		expect(globalCollision(globals, 'KeyT', profileInputSet(withKeyTAndBothMods))).toBe('toggle');
		expect(validateBindPlan(globals, draftFrom(s, withKeyTAndBothMods))).toContainEqual({
			kind: 'global-collision',
			inputId: 'KeyT',
			comboKind: 'toggle',
		});
	});

	it('reports both toggle and help when both share an unmodified code', () => {
		const s = baseState();
		const globals: Globals = {
			...s.globals,
			toggleCombo: { code: 'F8', ctrl: false, alt: false, shift: false, meta: false },
			helpCombo: { code: 'F8', ctrl: false, alt: false, shift: false, meta: false },
		};
		expect(globalCollisions(globals, 'F8')).toEqual(['toggle', 'help']);
		expect(globalCollision(globals, 'F8')).toBe('both');
		const draft = draftFrom(s, { ...s.profiles[0].bindings, F8: { t: 'b', i: 0 } });
		const issues = validateBindPlan(globals, draft);
		expect(issues).toContainEqual({ kind: 'global-collision', inputId: 'F8', comboKind: 'toggle' });
		expect(issues).toContainEqual({ kind: 'global-collision', inputId: 'F8', comboKind: 'help' });
	});

	it('flags explicit unlockCombo collisions and merges multiple hits as both', () => {
		const s = baseState();
		const unlockGlobals: Globals = {
			...s.globals,
			unlockCombo: { code: 'CapsLock', ctrl: false, alt: false, shift: false, meta: false },
		};
		expect(globalCollisions(unlockGlobals, 'CapsLock')).toEqual(['unlock']);
		expect(globalCollision(unlockGlobals, 'CapsLock')).toBe('unlock');

		const overlap: Globals = {
			...s.globals,
			unlockCombo: { code: 'F8', ctrl: false, alt: false, shift: false, meta: false },
		};
		expect(globalCollisions(overlap, 'F8')).toEqual(['toggle', 'unlock']);
		expect(globalCollision(overlap, 'F8')).toBe('both');
	});
});

describe('validateBindPlan unmapped', () => {
	it('reports an unmapped action when its only input is removed', () => {
		const s = baseState();
		const bindings = { ...s.profiles[0].bindings };
		delete bindings.Space; // Space is the sole input for btn.a (b:0)
		const draft = draftFrom(s, bindings);
		const issues = validateBindPlan(s.globals, draft);
		expect(issues).toContainEqual({ kind: 'unmapped', actionKey: 'b:0' });
	});

	it('yields no unmapped issues for a fully-bound default profile', () => {
		const s = baseState();
		const issues = validateBindPlan(s.globals, s.profiles[0]);
		expect(issues.some((i) => i.kind === 'unmapped')).toBe(false);
	});
});

describe('validateBindPlan invariants', () => {
	it("never returns an 'in-profile' issue", () => {
		const s = baseState();
		const bindings: Bindings = { ...s.profiles[0].bindings, F8: { t: 'b', i: 0 } };
		delete bindings.Space;
		const issues = validateBindPlan(s.globals, draftFrom(s, bindings));
		expect(issues.some((i) => i.kind === 'in-profile')).toBe(false);
	});
});

describe('inProfileConflict', () => {
	const bindings: Bindings = { KeyW: { t: 'a', a: 1, v: -1 }, Space: { t: 'b', i: 0 } };

	it('returns the current action key when the input is bound to a different action', () => {
		const r = inProfileConflict(bindings, 'Space', actionKey({ t: 'b', i: 7 }));
		expect(r).toEqual({ currentActionKey: 'b:0' });
	});

	it('returns null when the input is unbound', () => {
		expect(inProfileConflict(bindings, 'KeyZ', 'b:0')).toBeNull();
	});

	it('returns null when the input already drives the same action', () => {
		expect(inProfileConflict(bindings, 'Space', 'b:0')).toBeNull();
	});
});

describe('mouse→LStick activation conflict surfaces', () => {
	it('controller reuse of activation input is detectable as a named conflict key', () => {
		// Settings UI uses the synthetic key `mouseLStick` for ConflictDialog labels.
		// Both directions reuse the same confirmation flow; assert the key contract.
		const activationKey = 'mouseLStick';
		const controllerKey = actionKey({ t: 'b', i: 0 });
		expect(activationKey).not.toBe(controllerKey);
		expect(inProfileConflict({ KeyV: { t: 'b', i: 0 } }, 'KeyV', activationKey)).toEqual({
			currentActionKey: 'b:0',
		});
	});

	it('global shortcuts still block activation inputs', () => {
		const s = baseState();
		// F8 is toggle — blocked whether assigned as controller bind or activation.
		const issues = validateBindPlan(s.globals, draftFrom(s, { F8: { t: 'b', i: 0 } }));
		expect(issues).toContainEqual({
			kind: 'global-collision',
			inputId: 'F8',
			comboKind: 'toggle',
		});
	});

	it('validateBindPlan flags mouseLStickInput colliding with global toggle', () => {
		const s = baseState();
		const draft: Profile = { ...s.profiles[0], mouseLStickInput: 'F8' };
		const issues = validateBindPlan(s.globals, draft);
		expect(issues).toContainEqual({
			kind: 'global-collision',
			inputId: 'F8',
			comboKind: 'toggle',
		});
	});

	it('validateBindPlan flags mouseLStickInput colliding with unmodified global help', () => {
		const s = baseState();
		const globals: Globals = {
			...s.globals,
			helpCombo: { code: 'F9', ctrl: false, alt: false, shift: false, meta: false },
		};
		const draft: Profile = { ...s.profiles[0], mouseLStickInput: 'F9' };
		const issues = validateBindPlan(globals, draft);
		expect(issues).toContainEqual({
			kind: 'global-collision',
			inputId: 'F9',
			comboKind: 'help',
		});
	});

	it('validateBindPlan flags mouseLStickInput colliding with Shift+F9 iff Shift is also bound', () => {
		const s = baseState();
		// Default bindings include ShiftLeft -> L3, so F9 + ShiftLeft reaches Shift+F9
		const collidingDraft: Profile = { ...s.profiles[0], mouseLStickInput: 'F9' };
		expect(validateBindPlan(s.globals, collidingDraft)).toContainEqual({
			kind: 'global-collision',
			inputId: 'F9',
			comboKind: 'help',
		});

		// Once ShiftLeft is unbound/remapped, Shift+F9 is unreachable via profile bindings
		const remappedBindings = { ...s.profiles[0].bindings };
		delete remappedBindings.ShiftLeft;
		remappedBindings.KeyV = { t: 'b', i: 10 };
		const cleanDraft: Profile = {
			...s.profiles[0],
			bindings: remappedBindings,
			mouseLStickInput: 'F9',
		};
		const cleanIssues = validateBindPlan(s.globals, cleanDraft);
		expect(cleanIssues.some((i) => i.kind === 'global-collision')).toBe(false);
	});
});

// Sanity: registry has the actions referenced above.
describe('registry sanity for conflict tests', () => {
	it('btn.a maps to b:0', () => {
		const btnA = CONTROLLER_ACTIONS.find((a) => a.id === 'btn.a')!;
		expect(actionKey(btnA.action)).toBe('b:0');
	});
});
