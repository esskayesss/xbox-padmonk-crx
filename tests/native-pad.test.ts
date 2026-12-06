import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import { GAMEPAD_ID } from '../src/core/constants';
import { createGamepadState, snapshot } from '../src/core/gamepad-state';
import {
	createNativePadController,
	decideToggle,
	isTrustedNativeEvent,
	suppressionStatus,
	type NativeGamepadIdentity,
} from '../src/content/native-pad';
import { createRuntimeTransitionController } from '../src/content/runtime-transition';
import type { Config } from '../src/core/types';

const native0 = { id: 'native-0', index: 0 };
const native1 = { id: 'native-1', index: 1 };
const trusted = (gamepad: NativeGamepadIdentity) => ({ isTrusted: true, gamepad });

function config(overrides: Partial<Config> = {}): Config {
	return {
		...DEFAULT_CONFIG,
		...overrides,
		bindings: overrides.bindings ?? DEFAULT_CONFIG.bindings,
	};
}

function harness(initial = config(), pads: NativeGamepadIdentity[] = []) {
	const transitions: Config[] = [];
	const onNativeConnected = vi.fn();
	const onStatusChange = vi.fn();
	const pad = createNativePadController({
		initialDurableConfig: initial,
		initialNativeGamepads: pads,
		transition: (next) => transitions.push(next),
		onNativeConnected,
		onStatusChange,
	});
	return { pad, transitions, onNativeConnected, onStatusChange };
}

describe('native pad epoch machine', () => {
	it('seeds captured native pads and auto-suppresses without touching durable intent', () => {
		const h = harness(config({ enabled: true }), [native0]);
		expect(h.pad.status()).toMatchObject({
			nativeCount: 1,
			autoSuppressed: true,
			effectiveEnabled: false,
		});
		expect(h.pad.durableConfig().enabled).toBe(true);
		expect(h.transitions.at(-1)?.enabled).toBe(false);
	});

	it('keeps durable broadcasts intent-only: true never grants override, false revokes it', () => {
		const h = harness(config({ enabled: true }), [native0]);
		h.pad.setDurable(config({ enabled: true }));
		expect(h.pad.status()).toMatchObject({ autoSuppressed: true, overrideActive: false });
		h.pad.enableAnyway();
		h.pad.setDurable(config({ enabled: true }));
		expect(h.pad.status()).toMatchObject({ overrideActive: true, effectiveEnabled: true });
		h.pad.setDurable(config({ enabled: false }));
		expect(h.pad.status()).toMatchObject({ overrideActive: false, effectiveEnabled: false });
	});

	it('grants the override atomically with a durable false→true commit (enableAnyway flag)', () => {
		const h = harness(config({ enabled: false }), [native0]);
		h.pad.setDurable(config({ enabled: true }), true);
		expect(h.pad.status()).toMatchObject({ overrideActive: true, effectiveEnabled: true });
		// Outside an epoch the flag is meaningless.
		const idle = harness(config({ enabled: false }));
		idle.pad.setDurable(config({ enabled: true }), true);
		expect(idle.pad.status()).toMatchObject({ overrideActive: false, effectiveEnabled: true });
	});

	it('keeps one override across controllers and drops it when the epoch ends', () => {
		const h = harness();
		h.pad.handleConnected(trusted(native0));
		h.pad.enableAnyway();
		h.pad.handleConnected(trusted(native1));
		h.pad.handleDisconnected(trusted(native0));
		expect(h.pad.status()).toMatchObject({ nativeCount: 1, overrideActive: true });
		h.pad.handleDisconnected(trusted(native1));
		expect(h.pad.status()).toMatchObject({
			nativeCount: 0,
			overrideActive: false,
			effectiveEnabled: true,
		});
	});

	it('runs collision handling before suppression and skips redundant transitions', () => {
		const order: string[] = [];
		const pad = createNativePadController({
			initialDurableConfig: config(),
			transition: (next) => order.push(`transition:${next.enabled}`),
			onNativeConnected: () => order.push('collision'),
		});
		pad.handleConnected(trusted(native0));
		expect(order.slice(-2)).toEqual(['collision', 'transition:false']);

		pad.enableAnyway();
		const before = order.length;
		pad.handleConnected(trusted(native1));
		expect(order.slice(before)).toEqual(['collision']);
	});

	it('rejects synthetic events and padmonk snapshots, and reconciles from polling', () => {
		const h = harness();
		expect(h.pad.handleConnected({ isTrusted: false, gamepad: native0 })).toBe(false);
		expect(h.pad.handleConnected(trusted({ id: GAMEPAD_ID, index: 0 }))).toBe(false);
		expect(h.onNativeConnected).not.toHaveBeenCalled();
		expect(isTrustedNativeEvent({ isTrusted: true, gamepad: null })).toBe(false);

		h.pad.reconcile([null, { id: GAMEPAD_ID, index: 1 }, native0]);
		expect(h.pad.status().nativeCount).toBe(1);
		h.pad.reconcile([]);
		expect(h.pad.status().nativeCount).toBe(0);
	});

	it('suppresses a live virtual pad on native connect without any deferred reconnect', () => {
		vi.useFakeTimers();
		try {
			let current = config({ bindings: { Space: { t: 'b', i: 0 } } });
			const state = createGamepadState();
			const lifecycle: string[] = [];
			const runtime = createRuntimeTransitionController({
				state,
				getConfig: () => current,
				setConfig: (next) => {
					current = next;
				},
				now: () => 1,
				reserveIndex: () => 1,
				isReservedIndexOccupied: () => false,
				onConnect: (index) => lifecycle.push(`connect:${snapshot(state, index).index}`),
				onDisconnect: (index) => lifecycle.push(`disconnect:${snapshot(state, index).index}`),
				exitPointerLock: vi.fn(),
				reconcileNavGuard: vi.fn(),
			});
			const pad = createNativePadController({
				initialDurableConfig: current,
				transition: (next) => runtime.transition(next),
				onNativeConnected: (gamepad) => runtime.handleNativeGamepadConnected(gamepad.index),
			});
			runtime.applyInput('Space', true);
			pad.handleConnected(trusted(native1));
			expect(pad.status().effectiveEnabled).toBe(false);
			vi.runAllTimers();
			expect(lifecycle).toEqual(['connect:1', 'disconnect:1']);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('decideToggle (ISOLATED toggle authority)', () => {
	it('flips durable intent outside a native epoch', () => {
		const idle = suppressionStatus(0, false, true);
		expect(decideToggle(true, idle)).toEqual({ persistEnabled: false, enableAnyway: false });
		expect(decideToggle(false, suppressionStatus(0, false, false))).toEqual({
			persistEnabled: true,
			enableAnyway: false,
		});
	});

	it('enables this document during an epoch, persisting only when durably off', () => {
		expect(decideToggle(true, suppressionStatus(1, false, true))).toEqual({
			persistEnabled: null,
			enableAnyway: true,
		});
		expect(decideToggle(false, suppressionStatus(1, false, false))).toEqual({
			persistEnabled: true,
			enableAnyway: true,
		});
	});

	it('durably disables when the override is already active', () => {
		expect(decideToggle(true, suppressionStatus(1, true, true))).toEqual({
			persistEnabled: false,
			enableAnyway: false,
		});
	});
});
