// Native gamepad event gate for inject.ts capture listener.
// Synthetic page events must never alter virtual-pad reservation or lifecycle.

import { GAMEPAD_ID } from '../core/constants';

export interface NativeGamepadEvent {
	isTrusted: boolean;
	gamepad?: Pick<Gamepad, 'id' | 'index'> | null;
}

export interface GamepadEventCoordinator {
	handleNativeConnected(event: NativeGamepadEvent): boolean;
	handleNativeDisconnected(event: NativeGamepadEvent): boolean;
	/** Reconcile missed browser events from captured native getGamepads polling. */
	reconcileNativeGamepads(
		gamepads: Iterable<Pick<Gamepad, 'id' | 'index'> | null | undefined>,
	): void;
}

function isTrustedPhysicalGamepad(
	event: NativeGamepadEvent,
): event is NativeGamepadEvent & { gamepad: Pick<Gamepad, 'id' | 'index'> } {
	return (
		event.isTrusted &&
		event.gamepad !== null &&
		event.gamepad !== undefined &&
		event.gamepad.id !== GAMEPAD_ID
	);
}

/**
 * Filter Event-delivered lifecycle edges before runtime collision handling.
 * Polling has no Event.isTrusted signal: inject supplies captured native getter
 * output directly, while downstream suppression excludes virtual GAMEPAD_ID.
 */
export function createGamepadEventCoordinator(options: {
	onNativeConnected(gamepad: Pick<Gamepad, 'id' | 'index'>): void;
	onNativeDisconnected(gamepad: Pick<Gamepad, 'id' | 'index'>): void;
	onNativeReconciled(gamepads: Iterable<Pick<Gamepad, 'id' | 'index'> | null | undefined>): void;
}): GamepadEventCoordinator {
	return {
		handleNativeConnected(event): boolean {
			if (!isTrustedPhysicalGamepad(event)) return false;
			options.onNativeConnected(event.gamepad);
			return true;
		},
		handleNativeDisconnected(event): boolean {
			if (!isTrustedPhysicalGamepad(event)) return false;
			options.onNativeDisconnected(event.gamepad);
			return true;
		},
		reconcileNativeGamepads(gamepads): void {
			options.onNativeReconciled(gamepads);
		},
	};
}
