import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeProfilesState, type Globals } from '../src/core/profiles';
import {
	attachCaptureListeners,
	CONTEXT_MENU_SUPPRESS_MS,
	type CaptureMode,
} from '../src/options/settings-capture';
import { editGlobalCollision, firstGlobalCollision } from '../src/options/settings-validation';
import type { Combo } from '../src/core/types';

function fire(target: EventTarget, type: string, fields: Record<string, unknown> = {}): Event {
	const event = Object.assign(new Event(type, { cancelable: true }), {
		ctrlKey: false,
		altKey: false,
		shiftKey: false,
		metaKey: false,
		repeat: false,
		button: 0,
		...fields,
	});
	target.dispatchEvent(event);
	return event;
}

function setup(initial: CaptureMode) {
	const target = new EventTarget();
	let mode: CaptureMode = initial;
	let enabled = true;
	const inputs: string[] = [];
	const combos: Combo[] = [];
	const cancel = vi.fn(() => (mode = null));
	const detach = attachCaptureListeners(target, {
		enabled: () => enabled,
		mode: () => mode,
		// Committing ends capture, as the Settings page does.
		commitInput: (id) => {
			inputs.push(id);
			mode = null;
		},
		commitCombo: (combo) => {
			combos.push(combo);
			mode = null;
		},
		cancel,
	});
	return {
		target,
		inputs,
		combos,
		cancel,
		detach,
		setMode: (next: CaptureMode) => (mode = next),
		setEnabled: (next: boolean) => (enabled = next),
	};
}

describe('settings capture listeners', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('commits keyboard, mouse, and wheel input while capturing a binding', () => {
		const c = setup('binding');
		expect(fire(c.target, 'keydown', { code: 'KeyW' }).defaultPrevented).toBe(true);
		c.setMode('binding');
		fire(c.target, 'mousedown', { button: 2 });
		c.setMode('binding');
		fire(c.target, 'wheel', { deltaY: -1 });
		expect(c.inputs).toEqual(['KeyW', 'Mouse2', 'WheelUp']);
	});

	it('suppresses the context menu of the right click that committed Mouse2', () => {
		const c = setup('binding');
		fire(c.target, 'mousedown', { button: 2 });
		expect(c.inputs).toEqual(['Mouse2']);
		// Capture already ended, yet this click's menu is still swallowed once.
		expect(fire(c.target, 'contextmenu', { button: 2 }).defaultPrevented).toBe(true);
		expect(fire(c.target, 'contextmenu', { button: 2 }).defaultPrevented).toBe(false);
	});

	it('drops the Mouse2 suppression after the fallback timeout', () => {
		vi.useFakeTimers();
		const c = setup('activation');
		fire(c.target, 'mousedown', { button: 2 });
		vi.advanceTimersByTime(CONTEXT_MENU_SUPPRESS_MS);
		expect(fire(c.target, 'contextmenu', { button: 2 }).defaultPrevented).toBe(false);
	});

	it('does not arm suppression for other mouse buttons', () => {
		const c = setup('binding');
		fire(c.target, 'mousedown', { button: 1 });
		expect(fire(c.target, 'contextmenu', { button: 2 }).defaultPrevented).toBe(false);
	});

	it('still blocks the context menu while capture stays open', () => {
		const c = setup('binding');
		expect(fire(c.target, 'contextmenu', { button: 2 }).defaultPrevented).toBe(true);
	});

	it('Escape cancels without committing', () => {
		const c = setup('binding');
		fire(c.target, 'keydown', { code: 'Escape' });
		expect(c.cancel).toHaveBeenCalledTimes(1);
		expect(c.inputs).toEqual([]);
	});

	it('activation capture swallows wheel without committing', () => {
		const c = setup('activation');
		expect(fire(c.target, 'wheel', { deltaY: 1 }).defaultPrevented).toBe(true);
		fire(c.target, 'mousedown', { button: 3 });
		expect(c.inputs).toEqual(['Mouse3']);
	});

	it('left clicks on controls stay normal clicks', () => {
		const c = setup('binding');
		const control = { closest: () => ({}) };
		const event = new Event('mousedown', { cancelable: true });
		Object.assign(event, { button: 0 });
		Object.defineProperty(event, 'target', { value: control });
		c.target.dispatchEvent(event);
		expect(c.inputs).toEqual([]);
	});

	it('commits modified combos on keydown and modifier-only combos on keyup', () => {
		const c = setup('combo');
		fire(c.target, 'keydown', { code: 'KeyP', ctrlKey: true });
		expect(c.combos).toEqual([{ code: 'KeyP', ctrl: true, alt: false, shift: false, meta: false }]);
		c.setMode('combo');
		fire(c.target, 'keydown', { code: 'AltLeft', altKey: true });
		expect(c.combos).toHaveLength(1);
		fire(c.target, 'keyup', { code: 'AltLeft' });
		expect(c.combos[1]).toEqual({
			code: 'AltLeft',
			ctrl: false,
			alt: false,
			shift: false,
			meta: false,
		});
	});

	it('a modifier followed by a key commits the full combo, not the modifier', () => {
		const c = setup('combo');
		fire(c.target, 'keydown', { code: 'ShiftLeft', shiftKey: true });
		fire(c.target, 'keydown', { code: 'KeyH', shiftKey: true });
		fire(c.target, 'keyup', { code: 'ShiftLeft' });
		expect(c.combos).toEqual([{ code: 'KeyH', ctrl: false, alt: false, shift: true, meta: false }]);
	});

	it('drops a held modifier when the capture mode switches', () => {
		const c = setup('combo');
		fire(c.target, 'keydown', { code: 'AltLeft', altKey: true });
		c.setMode('binding');
		fire(c.target, 'wheel', { deltaY: 1 });
		c.setMode('combo');
		fire(c.target, 'keyup', { code: 'AltLeft' });
		expect(c.combos).toEqual([]);
	});

	it('drops a held modifier on Escape cancellation', () => {
		const c = setup('combo');
		fire(c.target, 'keydown', { code: 'ControlLeft', ctrlKey: true });
		fire(c.target, 'keydown', { code: 'Escape' });
		c.setMode('combo');
		fire(c.target, 'keyup', { code: 'ControlLeft' });
		expect(c.combos).toEqual([]);
	});

	it('drops a held modifier when the page resets capture', () => {
		const c = setup('combo');
		fire(c.target, 'keydown', { code: 'ShiftLeft', shiftKey: true });
		// Cancelled and restarted by clicks, with no event seeing the null mode.
		c.detach.reset();
		fire(c.target, 'keyup', { code: 'ShiftLeft' });
		expect(c.combos).toEqual([]);
	});

	it('drops a held modifier when the window loses focus', () => {
		const c = setup('combo');
		fire(c.target, 'keydown', { code: 'MetaLeft', metaKey: true });
		fire(c.target, 'blur');
		fire(c.target, 'keyup', { code: 'MetaLeft' });
		expect(c.combos).toEqual([]);
		// A focused element's blur (not the window's) leaves the held modifier alone.
		fire(c.target, 'keydown', { code: 'AltLeft', altKey: true });
		const element = new Event('blur');
		Object.defineProperty(element, 'target', { value: {} });
		c.target.dispatchEvent(element);
		fire(c.target, 'keyup', { code: 'AltLeft' });
		expect(c.combos).toHaveLength(1);
	});

	it('ignores input when disabled, idle, or detached', () => {
		const c = setup('binding');
		c.setEnabled(false);
		expect(fire(c.target, 'keydown', { code: 'KeyA' }).defaultPrevented).toBe(false);
		c.setEnabled(true);
		c.setMode(null);
		fire(c.target, 'mousedown', { button: 1 });
		c.setMode('binding');
		c.detach();
		fire(c.target, 'keydown', { code: 'KeyB' });
		expect(c.inputs).toEqual([]);
	});
});

describe('settings global-shortcut validation', () => {
	const state = normalizeProfilesState(undefined);
	const globals: Globals = {
		...state.globals,
		toggleCombo: { code: 'KeyP', ctrl: false, alt: false, shift: false, meta: false },
		helpCombo: { code: 'KeyP', ctrl: false, alt: false, shift: false, meta: false },
	};

	it('flags edit-time collisions against any supplied globals', () => {
		const profile = { bindings: {}, mouseLStickInput: null };
		expect(editGlobalCollision([state.globals, globals], profile, 'KeyP')).toEqual([
			'toggle',
			'help',
		]);
		expect(editGlobalCollision([globals], profile, 'KeyQ')).toBeNull();
	});

	it('reports a modified shortcut once its modifier becomes bound', () => {
		const ctrlP: Globals = {
			...state.globals,
			toggleCombo: { code: 'KeyP', ctrl: true, alt: false, shift: false, meta: false },
		};
		const profile = { bindings: { KeyP: { t: 'b' as const, i: 0 } }, mouseLStickInput: null };
		expect(editGlobalCollision([ctrlP], profile, 'ControlLeft')).toEqual(['toggle']);
	});

	it('merges toggle, help, and unlock hits for the first colliding input at save time', () => {
		const profile = { ...state.profiles[0], bindings: { KeyP: { t: 'b' as const, i: 0 } } };
		expect(firstGlobalCollision(globals, profile)).toEqual({
			inputId: 'KeyP',
			comboKinds: ['toggle', 'help'],
		});
		const withUnlock: Globals = {
			...globals,
			unlockCombo: { code: 'KeyP', ctrl: false, alt: false, shift: false, meta: false },
		};
		expect(firstGlobalCollision(withUnlock, profile)).toEqual({
			inputId: 'KeyP',
			comboKinds: ['toggle', 'help', 'unlock'],
		});
		expect(firstGlobalCollision(state.globals, { ...profile, bindings: {} })).toBeNull();
	});
});
