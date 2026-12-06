// Pure factory for the navigator.getGamepads override + connect/disconnect event
// builders. No global patching here — content runtime owns reservations and
// lifecycle transitions.

import { snapshot } from './gamepad-state';
import type { GamepadState } from './types';

/** Native getGamepads, bound to navigator (or null when unavailable). */
export type NativeGetGamepads = (() => (Gamepad | null)[]) | null;

export interface GetGamepadsOverrideOptions {
	/** Captured native getGamepads (already bound), or null. */
	native: NativeGetGamepads;
	/** Live virtual-pad state to snapshot. Disabled runtime is always disconnected. */
	state: GamepadState;
}

/** Find first unused native slot without changing runtime state. */
export function findFreeGamepadIndex(native: readonly (Gamepad | null | undefined)[]): number {
	const slot = native.findIndex((gamepad) => gamepad == null);
	return slot === -1 ? native.length : slot;
}

/**
 * Build a function matching `navigator.getGamepads`. Getter consumes only an
 * existing reservation. It never reserves, reconnects, or emits events: those
 * transitions belong to content runtime so page polls cannot synchronously
 * create lifecycle events.
 */
export function createGetGamepadsOverride(
	opts: GetGamepadsOverrideOptions,
): () => (Gamepad | null)[] {
	const { native, state } = opts;
	return function getGamepadsOverride(): (Gamepad | null)[] {
		// Normalize sparse/undefined slots to null so pages filtering `!== null`
		// never see holes, whether or not the virtual pad is connected.
		const real = native ? Array.from(native(), (pad) => pad ?? null) : [];
		if (!state.connected || state.virtualIndex === null) return real;

		const index = state.virtualIndex;
		if (real[index] !== null && real[index] !== undefined) return real;
		const out = [...real];
		while (out.length <= index) out.push(null);
		out[index] = snapshot(state, index);
		return out;
	};
}

/**
 * Build a gamepad lifecycle event. Prefers standard `GamepadEvent`; falls back
 * to plain Event with gamepad attached for engines lacking constructor.
 */
export function makeGamepadEvent(
	type: 'gamepadconnected' | 'gamepaddisconnected',
	gamepad: Gamepad,
): Event {
	try {
		return new GamepadEvent(type, { gamepad });
	} catch {
		const ev = new Event(type);
		(ev as unknown as { gamepad: Gamepad }).gamepad = gamepad;
		return ev;
	}
}

/** Convenience: gamepadconnected event for given snapshot. */
export function makeGamepadConnectedEvent(gamepad: Gamepad): Event {
	return makeGamepadEvent('gamepadconnected', gamepad);
}

/** Convenience: gamepaddisconnected event for given snapshot. */
export function makeGamepadDisconnectedEvent(gamepad: Gamepad): Event {
	return makeGamepadEvent('gamepaddisconnected', gamepad);
}
