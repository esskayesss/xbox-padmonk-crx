// Unified native-pad state machine for one injected document (MAIN world).
//
// A "native epoch" begins when the real-pad count goes 0 → 1+ and ends when the
// last real pad disappears. During an epoch the virtual pad auto-suppresses
// unless this document explicitly opts in ("Enable anyway"). Durable `enabled`
// is shared intent owned by the ISOLATED bridge; this module only projects it
// into an effective runtime config and never persists anything.
//
// Replaces gamepad-event-coordinator + native-gamepad-suppression +
// native-runtime-coordinator.

import { GAMEPAD_ID } from '../core/constants';
import type { Config } from '../core/types';

export interface NativeGamepadIdentity {
	id: string;
	index: number;
}

export interface NativeGamepadEvent {
	isTrusted: boolean;
	gamepad?: NativeGamepadIdentity | null;
}

export interface NativeSuppressionStatus {
	nativeCount: number;
	inNativeEpoch: boolean;
	overrideActive: boolean;
	autoSuppressed: boolean;
	effectiveEnabled: boolean;
}

function isRealNativeGamepad(
	gamepad: NativeGamepadIdentity | null | undefined,
): gamepad is NativeGamepadIdentity {
	return Boolean(gamepad && gamepad.id !== GAMEPAD_ID && Number.isInteger(gamepad.index));
}

/** Synthetic page events and padmonk's own pad never count as native hardware. */
export function isTrustedNativeEvent(
	event: NativeGamepadEvent,
): event is NativeGamepadEvent & { gamepad: NativeGamepadIdentity } {
	return event.isTrusted && isRealNativeGamepad(event.gamepad);
}

/** Pure epoch status for a pad set + override flag + durable intent. */
export function suppressionStatus(
	nativeCount: number,
	overrideActive: boolean,
	durableEnabled: boolean,
): NativeSuppressionStatus {
	const inNativeEpoch = nativeCount > 0;
	const autoSuppressed = inNativeEpoch && durableEnabled && !overrideActive;
	return {
		nativeCount,
		inNativeEpoch,
		overrideActive,
		autoSuppressed,
		effectiveEnabled: durableEnabled && !autoSuppressed,
	};
}

/**
 * What a trusted toggle-combo press means, decided in the ISOLATED world from
 * durable intent plus MAIN's last reported epoch status.
 *   - during an epoch, a suppressed or disabled pad turns on for this document
 *     (persisting durable true only when it was off),
 *   - during an epoch with an active override, toggling durably disables,
 *   - otherwise toggling flips durable intent.
 */
export function decideToggle(
	durableEnabled: boolean,
	status: Pick<NativeSuppressionStatus, 'inNativeEpoch' | 'autoSuppressed'>,
): { persistEnabled: boolean | null; enableAnyway: boolean } {
	if (status.inNativeEpoch && (status.autoSuppressed || !durableEnabled)) {
		return { persistEnabled: durableEnabled ? null : true, enableAnyway: true };
	}
	return { persistEnabled: !durableEnabled, enableAnyway: false };
}

export interface NativePadController {
	/** Durable config from the bridge. `enableAnyway` grants this document's epoch override. */
	setDurable(config: Config, enableAnyway?: boolean): void;
	/** Explicit local consent for the current native epoch (requires durable enabled). */
	enableAnyway(): void;
	/** Trusted gamepadconnected: collision handling first, then suppression. */
	handleConnected(event: NativeGamepadEvent): boolean;
	handleDisconnected(event: NativeGamepadEvent): boolean;
	/** Captured-native polling fallback for events missed while backgrounded. */
	reconcile(gamepads: Iterable<NativeGamepadIdentity | null | undefined>): void;
	status(): NativeSuppressionStatus;
	durableConfig(): Config;
}

export interface NativePadControllerOptions {
	initialDurableConfig: Config;
	initialNativeGamepads?: Iterable<NativeGamepadIdentity | null | undefined>;
	/** Apply effective config to the runtime transition owner. */
	transition(config: Config): void;
	/** Runs before suppression so the virtual pad vacates a natively claimed slot first. */
	onNativeConnected(gamepad: NativeGamepadIdentity): void;
	/** Effective status changed (HUD / ISOLATED mirror). */
	onStatusChange?(status: NativeSuppressionStatus): void;
}

export function createNativePadController(
	options: NativePadControllerOptions,
): NativePadController {
	const pads = new Map<number, string>();
	let overrideActive = false;
	let durable = options.initialDurableConfig;

	const status = (): NativeSuppressionStatus =>
		suppressionStatus(pads.size, overrideActive, durable.enabled);

	function sync(): void {
		options.transition({ ...durable, enabled: status().effectiveEnabled });
		options.onStatusChange?.(status());
	}

	/** Replace the pad set; a fresh or ended epoch never inherits an old override. */
	function replacePads(next: Map<number, string>): boolean {
		const changed =
			pads.size !== next.size || [...next].some(([index, id]) => pads.get(index) !== id);
		if (!changed) return false;
		const wasEmpty = pads.size === 0;
		pads.clear();
		for (const [index, id] of next) pads.set(index, id);
		if (wasEmpty || pads.size === 0) overrideActive = false;
		return true;
	}

	function syncIfStatusChanged(mutate: () => boolean): void {
		const before = status();
		if (!mutate()) return;
		const after = status();
		if (
			before.inNativeEpoch !== after.inNativeEpoch ||
			before.overrideActive !== after.overrideActive ||
			before.effectiveEnabled !== after.effectiveEnabled
		) {
			sync();
		}
	}

	function enableAnyway(): void {
		if (pads.size === 0 || overrideActive) return;
		overrideActive = true;
		sync();
	}

	function setDurable(config: Config, grantOverride = false): void {
		durable = config;
		// Broadcasts are intent-only: false revokes this document's override;
		// true never grants one (only an explicit local enableAnyway does).
		if (!config.enabled) overrideActive = false;
		if (grantOverride && config.enabled && pads.size > 0) overrideActive = true;
		sync();
	}

	function handleConnected(event: NativeGamepadEvent): boolean {
		if (!isTrustedNativeEvent(event)) return false;
		const { gamepad } = event;
		options.onNativeConnected(gamepad);
		syncIfStatusChanged(() => {
			if (pads.get(gamepad.index) === gamepad.id) return false;
			return replacePads(new Map(pads).set(gamepad.index, gamepad.id));
		});
		return true;
	}

	function handleDisconnected(event: NativeGamepadEvent): boolean {
		if (!isTrustedNativeEvent(event)) return false;
		const { gamepad } = event;
		syncIfStatusChanged(() => {
			if (pads.get(gamepad.index) !== gamepad.id) return false;
			const next = new Map(pads);
			next.delete(gamepad.index);
			return replacePads(next);
		});
		return true;
	}

	function reconcile(gamepads: Iterable<NativeGamepadIdentity | null | undefined>): void {
		syncIfStatusChanged(() => {
			const next = new Map<number, string>();
			for (const gamepad of gamepads) {
				if (isRealNativeGamepad(gamepad)) next.set(gamepad.index, gamepad.id);
			}
			return replacePads(next);
		});
	}

	if (options.initialNativeGamepads) {
		for (const gamepad of options.initialNativeGamepads) {
			if (isRealNativeGamepad(gamepad)) pads.set(gamepad.index, gamepad.id);
		}
	}
	sync();

	return {
		setDurable,
		enableAnyway,
		handleConnected,
		handleDisconnected,
		reconcile,
		status,
		durableConfig: () => durable,
	};
}
