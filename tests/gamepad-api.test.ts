import { describe, expect, it } from 'vitest';
import { createGetGamepadsOverride, findFreeGamepadIndex } from '../src/core/gamepad-api';
import { createGamepadState, snapshot } from '../src/core/gamepad-state';
import { GAMEPAD_ID } from '../src/core/constants';

function fakeReal(slots: (Gamepad | null)[]): () => (Gamepad | null)[] {
	return () => slots.slice();
}

function connectedState(index: number) {
	const state = createGamepadState();
	state.connected = true;
	state.virtualIndex = index;
	return state;
}

describe('findFreeGamepadIndex', () => {
	it('is pure and selects first null slot or append position', () => {
		const real = [{ id: 'native' } as Gamepad, null, null];
		expect(findFreeGamepadIndex(real)).toBe(1);
		expect(real).toEqual([{ id: 'native' }, null, null]);
		expect(findFreeGamepadIndex([{} as Gamepad])).toBe(1);
	});
});

describe('createGetGamepadsOverride', () => {
	it('returns native list untouched when virtual pad is disconnected', () => {
		const state = connectedState(1);
		const real: (Gamepad | null)[] = [null, null];
		state.connected = false;
		const disconnected = createGetGamepadsOverride({ native: fakeReal(real), state });
		expect(disconnected()).toEqual(real);
	});

	it('consumes existing reservation without creating one', () => {
		const state = createGamepadState();
		state.connected = true;
		const real: (Gamepad | null)[] = [null, null];
		const fn = createGetGamepadsOverride({ native: fakeReal(real), state });
		expect(fn()).toEqual(real);
		expect(state.virtualIndex).toBeNull();
	});

	it('places snapshot at pre-reserved index and preserves native pads', () => {
		const state = connectedState(1);
		const native0 = { id: 'native-0', index: 0 } as unknown as Gamepad;
		const fn = createGetGamepadsOverride({ native: fakeReal([native0, null, null]), state });

		const out = fn();
		expect(out[0]).toBe(native0);
		expect(out[1]).toMatchObject({ id: GAMEPAD_ID, index: 1 });
		expect(state.virtualIndex).toBe(1);
	});

	it('keeps reserved index stable across polling even if earlier slot opens', () => {
		const state = connectedState(1);
		const native0 = { id: 'native-0', index: 0 } as unknown as Gamepad;
		const native2 = { id: 'native-2', index: 2 } as unknown as Gamepad;
		let slots: (Gamepad | null)[] = [native0, null, native2];
		const fn = createGetGamepadsOverride({ native: () => slots.slice(), state });

		expect(fn()[1]).toMatchObject({ id: GAMEPAD_ID, index: 1 });
		slots = [null, null, native2];
		expect(fn()[1]).toMatchObject({ id: GAMEPAD_ID, index: 1 });
	});

	it('returns occupied native slot without virtual pad or getter side effects', () => {
		const state = connectedState(1);
		state.timestamp = 42;
		const native0 = { id: 'native-0', index: 0 } as unknown as Gamepad;
		const native1 = { id: 'native-1', index: 1 } as unknown as Gamepad;
		const fn = createGetGamepadsOverride({ native: fakeReal([native0, native1]), state });
		const before = {
			connected: state.connected,
			index: state.virtualIndex,
			timestamp: state.timestamp,
		};

		expect(fn()).toEqual([native0, native1]);
		expect({
			connected: state.connected,
			index: state.virtualIndex,
			timestamp: state.timestamp,
		}).toEqual(before);
	});

	it('handles null native getGamepads at a pre-reserved index', () => {
		const state = connectedState(0);
		const fn = createGetGamepadsOverride({ native: null, state });
		expect(fn()[0]).toMatchObject({ id: GAMEPAD_ID, index: 0 });
	});

	it('pads preceding slots with null instead of sparse holes when virtualIndex exceeds native length', () => {
		const state = connectedState(2);
		const fnNull = createGetGamepadsOverride({ native: null, state });
		const outNull = fnNull();
		expect(outNull).toHaveLength(3);
		expect(outNull[0]).toBeNull();
		expect(outNull[1]).toBeNull();
		expect(outNull[2]).toMatchObject({ id: GAMEPAD_ID, index: 2 });

		const fnShort = createGetGamepadsOverride({ native: fakeReal([]), state });
		const outShort = fnShort();
		expect(outShort).toHaveLength(3);
		expect(outShort[0]).toBeNull();
		expect(outShort[1]).toBeNull();
		expect(outShort[2]).toMatchObject({ id: GAMEPAD_ID, index: 2 });
	});

	it('snapshot in override reflects live state', () => {
		const state = connectedState(0);
		state.buttons[0] = 1;
		const fn = createGetGamepadsOverride({ native: fakeReal([null]), state });
		const out = fn();
		const ref = snapshot(state, 0);
		expect(out[0]).not.toBe(ref);
		expect(out[0]).toMatchObject({ id: ref.id, index: 0, connected: true });
		expect(out[0]!.buttons[0].pressed).toBe(true);
	});
});
