// Per-document native-controller soft-suppression policy.
//
// Tracks physical native pads only. It never writes durable settings: callers
// project its effective enabled value into runtime and persist durable intent
// separately. Each instance is intentionally document-local: native epoch state
// and pending deferred reconnect ownership never cross document/frame boundaries.

import { GAMEPAD_ID } from '../core/constants';

export interface NativeGamepadIdentity {
	id: string;
	index: number;
}

export interface NativeSuppressionStatus {
	nativeCount: number;
	inNativeEpoch: boolean;
	overrideActive: boolean;
	autoSuppressed: boolean;
	effectiveEnabled: boolean;
}

export interface NativeGamepadSuppressionPolicy {
	/** Seed/reconcile against captured native navigator.getGamepads() output. */
	reconcile(gamepads: Iterable<NativeGamepadIdentity | null | undefined>): boolean;
	/** Record one trusted native connect event. */
	nativeConnected(gamepad: NativeGamepadIdentity): boolean;
	/** Record one trusted native disconnect event. */
	nativeDisconnected(gamepad: NativeGamepadIdentity): boolean;
	/** User elects to run virtual pad during current native connection epoch. */
	enableAnyway(durableEnabled: boolean): boolean;
	/** React to durable preference changes without ever mutating that preference. */
	durableEnabledChanged(previous: boolean, next: boolean): boolean;
	status(durableEnabled: boolean): NativeSuppressionStatus;
}

function isRealNativeGamepad(
	gamepad: NativeGamepadIdentity | null | undefined,
): gamepad is NativeGamepadIdentity {
	return Boolean(gamepad && gamepad.id !== GAMEPAD_ID && Number.isInteger(gamepad.index));
}

/**
 * Create an isolated native-controller epoch state machine.
 *
 * An epoch begins only when real-pad count changes 0 → 1+, never resets while
 * one or more native pads remain, and ends when final native pad disappears.
 */
export function createNativeGamepadSuppressionPolicy(): NativeGamepadSuppressionPolicy {
	const nativePads = new Map<number, string>();
	let overrideActive = false;

	function transitionTo(next: Map<number, string>): boolean {
		const wasEmpty = nativePads.size === 0;
		const isEmpty = next.size === 0;
		const changed =
			nativePads.size !== next.size ||
			[...next].some(([index, id]) => nativePads.get(index) !== id);
		if (!changed) return false;
		nativePads.clear();
		for (const [index, id] of next) nativePads.set(index, id);
		// A fresh epoch must never inherit an old override. Ending an epoch also
		// drops it, so re-enabling after a reconnect is always deliberate.
		if ((wasEmpty && !isEmpty) || isEmpty) overrideActive = false;
		return true;
	}

	function setOne(gamepad: NativeGamepadIdentity): boolean {
		if (!isRealNativeGamepad(gamepad) || nativePads.get(gamepad.index) === gamepad.id) return false;
		const next = new Map(nativePads);
		next.set(gamepad.index, gamepad.id);
		return transitionTo(next);
	}

	function removeOne(gamepad: NativeGamepadIdentity): boolean {
		if (!isRealNativeGamepad(gamepad) || nativePads.get(gamepad.index) !== gamepad.id) return false;
		const next = new Map(nativePads);
		next.delete(gamepad.index);
		return transitionTo(next);
	}

	return {
		reconcile(gamepads): boolean {
			const next = new Map<number, string>();
			for (const gamepad of gamepads) {
				if (isRealNativeGamepad(gamepad)) next.set(gamepad.index, gamepad.id);
			}
			return transitionTo(next);
		},
		nativeConnected: setOne,
		nativeDisconnected: removeOne,
		enableAnyway(durableEnabled): boolean {
			if (!durableEnabled || nativePads.size === 0 || overrideActive) return false;
			overrideActive = true;
			return true;
		},
		durableEnabledChanged(_previous, next): boolean {
			if (nativePads.size === 0) return false;
			const before = overrideActive;
			// Durable state is shared intent, never document-local consent. A false
			// broadcast revokes this document's override; true leaves it unchanged.
			if (!next) overrideActive = false;
			return before !== overrideActive;
		},
		status(durableEnabled): NativeSuppressionStatus {
			const inNativeEpoch = nativePads.size > 0;
			const autoSuppressed = inNativeEpoch && durableEnabled && !overrideActive;
			return {
				nativeCount: nativePads.size,
				inNativeEpoch,
				overrideActive,
				autoSuppressed,
				effectiveEnabled: durableEnabled && !autoSuppressed,
			};
		},
	};
}
