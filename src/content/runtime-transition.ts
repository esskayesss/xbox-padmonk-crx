// Runtime transition controller for virtual-pad config/lifecycle changes.
//
// Keeps all config origins (bridge storage updates and keyboard toggle) on one
// path, so disabled state cannot leave stale inputs, axes, or lifecycle state.

import { resetGamepadState } from '../core/gamepad-state';
import { syncInputs } from '../core/mapper';
import type { Config, GamepadState } from '../core/types';

export interface RuntimeTransitionControllerOptions {
	state: GamepadState;
	getConfig(): Config;
	setConfig(config: Config): void;
	now(): number;
	/** Find an unused virtual Gamepad slot for a new connection. */
	reserveIndex(): number;
	/** True when native polling still occupies current virtual reservation. */
	isReservedIndexOccupied(): boolean;
	onConnect(index: number): void;
	onDisconnect(index: number): void;
	exitPointerLock(): void;
	/** Re-evaluate nav guard after every relevant config transition. */
	reconcileNavGuard(): void;
}

export interface RuntimeTransitionController {
	/** Apply every complete config replacement, regardless of origin. */
	transition(next: Config): void;
	/** Apply one physical controller-binding edge. Releases always clear stale held state. */
	applyInput(id: string, down: boolean): void;
	/** Connect/sync for a trusted mode-activation edge that has no controller binding. */
	applyActivationInput(): void;
	/** Deliberately cycle lifecycle when a reserved slot becomes natively occupied. */
	reconnect(): void;
	/** Sample native occupancy from the controller-owned RAF loop. */
	monitorNativeGamepads(): void;
	/** Handle early-captured trusted native gamepadconnected event. */
	handleNativeGamepadConnected(index: number): void;
}

/**
 * Own virtual-pad state transitions. DOM/page effects remain injected callbacks,
 * making edge cases testable without a browser world.
 */
export function createRuntimeTransitionController(
	opts: RuntimeTransitionControllerOptions,
): RuntimeTransitionController {
	const { state } = opts;
	let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
	let deferredReconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let fallbackCollisionIndex: number | null = null;

	function cancelFallback(): void {
		if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
		fallbackTimer = undefined;
		fallbackCollisionIndex = null;
	}

	function cancelPendingTimers(): void {
		cancelFallback();
		if (deferredReconnectTimer !== undefined) clearTimeout(deferredReconnectTimer);
		deferredReconnectTimer = undefined;
	}

	function sameAction(
		left: Config['bindings'][string] | undefined,
		right: Config['bindings'][string] | undefined,
	): boolean {
		if (!left || !right || left.t !== right.t) return false;
		if (left.t === 'b' && right.t === 'b') return left.i === right.i;
		if (left.t === 'a' && right.t === 'a') return left.a === right.a && left.v === right.v;
		return false;
	}

	function disconnect(): boolean {
		cancelPendingTimers();
		if (!state.connected) {
			state.virtualIndex = null;
			return false;
		}
		const index = state.virtualIndex ?? 0;
		// Set false BEFORE callback and advance timestamp so disconnect snapshot is truthful.
		state.connected = false;
		state.timestamp = opts.now();
		opts.onDisconnect(index);
		state.virtualIndex = null;
		return true;
	}

	function connect(): boolean {
		if (state.connected) return false;
		state.virtualIndex = opts.reserveIndex();
		state.connected = true;
		state.timestamp = opts.now();
		opts.onConnect(state.virtualIndex);
		return true;
	}

	function transition(next: Config): void {
		const previous = opts.getConfig();
		opts.setConfig(next);
		cancelPendingTimers();

		// Releasing lockPointerOnClick or disabling frees Padmonk's own pointer lock
		// without disturbing a site-owned lock.
		if (
			(previous.enabled && !next.enabled) ||
			(previous.lockPointerOnClick && !next.lockPointerOnClick)
		) {
			opts.exitPointerLock();
		}

		if (!next.enabled) {
			// Disable is a hard boundary: no held input, integrator, axis/button output,
			// or stale reserved index may survive into a later enable.
			resetGamepadState(state);
			disconnect();
			opts.reconcileNavGuard();
			return;
		}

		if (!previous.enabled) {
			// Entering enabled from disabled: clear any stale outputs, then connect
			// eagerly so xCloud sees a controller immediately without modals.
			resetGamepadState(state);
			disconnect();
			connect();
			opts.reconcileNavGuard();
			return;
		}

		// A held id remains valid only when its action is structurally unchanged.
		// KeyW moving from left-stick to A must not synthesize held A until a new,
		// trusted physical press arrives.
		for (const id of state.held) {
			if (!sameAction(previous.bindings[id], next.bindings[id])) state.held.delete(id);
		}
		// Reflect pruning immediately; waiting for RAF leaves one stale poll frame.
		syncInputs(next, state, opts.now());
		if (!state.connected) connect();
		opts.reconcileNavGuard();
	}

	function applyInput(id: string, down: boolean): void {
		const config = opts.getConfig();
		if (!down) {
			// Keyup/mouseup may arrive after disable or binding removal. Always release.
			state.held.delete(id);
			if (config.enabled) syncInputs(config, state, opts.now());
			return;
		}
		if (!config.enabled || !config.bindings[id]) return;
		state.held.add(id);
		syncInputs(config, state, opts.now());
		connect();
	}

	function applyActivationInput(): void {
		const config = opts.getConfig();
		if (!config.enabled) return;
		syncInputs(config, state, opts.now());
		connect();
	}

	function reconnect(): void {
		if (!state.connected || !opts.getConfig().enabled) return;
		disconnect();
		connect();
	}

	function scheduleFallback(collisionIndex: number): void {
		if (fallbackTimer !== undefined) return;
		fallbackCollisionIndex = collisionIndex;
		// RAF may observe native state before browser dispatches gamepadconnected.
		// Give capture listener a bounded chance to preserve native event ordering.
		fallbackTimer = setTimeout(() => {
			const observedIndex = fallbackCollisionIndex;
			fallbackTimer = undefined;
			fallbackCollisionIndex = null;
			if (
				observedIndex === null ||
				!opts.getConfig().enabled ||
				!state.connected ||
				state.virtualIndex !== observedIndex ||
				!opts.isReservedIndexOccupied()
			) {
				return;
			}
			reconnect();
		}, 150);
	}

	function monitorNativeGamepads(): void {
		if (!state.connected || !opts.getConfig().enabled) return;
		const collisionIndex = state.virtualIndex;
		if (collisionIndex !== null && opts.isReservedIndexOccupied()) scheduleFallback(collisionIndex);
	}

	function handleNativeGamepadConnected(index: number): void {
		// Capture owns this collision over any RAF fallback. Disconnect before page
		// listeners run, then defer virtual reconnect until native event propagation.
		if (state.connected && state.virtualIndex === index) {
			disconnect();
			deferredReconnectTimer = setTimeout(() => {
				deferredReconnectTimer = undefined;
				if (opts.getConfig().enabled && !state.connected) connect();
			}, 0);
		}
	}

	return {
		transition,
		applyInput,
		applyActivationInput,
		reconnect,
		monitorNativeGamepads,
		handleNativeGamepadConnected,
	};
}
