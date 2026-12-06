import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import { createGamepadState, snapshot } from '../src/core/gamepad-state';
import { createNativeRuntimeCoordinator } from '../src/content/native-runtime-coordinator';
import { createRuntimeTransitionController } from '../src/content/runtime-transition';
import type { Config } from '../src/core/types';

const native0 = { id: 'native-0', index: 0 };
const native1 = { id: 'native-1', index: 1 };

function config(overrides: Partial<Config> = {}): Config {
	return {
		...DEFAULT_CONFIG,
		...overrides,
		bindings: overrides.bindings ?? { ...DEFAULT_CONFIG.bindings },
	};
}

function makeCoordinator(initial = config(), nativePads: (typeof native0)[] = []) {
	const transitions: Config[] = [];
	const persistEnabled = vi.fn();
	const onNativeConnected = vi.fn();
	const coordinator = createNativeRuntimeCoordinator({
		initialDurableConfig: initial,
		initialNativeGamepads: nativePads,
		transition: (next) => transitions.push(next),
		onNativeConnected,
		persistEnabled,
	});
	return { coordinator, transitions, persistEnabled, onNativeConnected };
}

describe('native runtime coordinator', () => {
	it('keeps asset handshake and durable hydration intent-only with a native seed', () => {
		const h = makeCoordinator(config({ enabled: true }), [native0]);
		expect(h.coordinator.status()).toMatchObject({ autoSuppressed: true, effectiveEnabled: false });

		// Asset-only bridge handshake carries normalized defaults; it must not grant
		// consent. Later hydrated false then broadcast true are intent-only too.
		h.coordinator.setDurableEnabled(config({ enabled: true }));
		expect(h.coordinator.status()).toMatchObject({ autoSuppressed: true, overrideActive: false });
		h.coordinator.setDurableEnabled(config({ enabled: false }));
		expect(h.coordinator.status()).toMatchObject({
			effectiveEnabled: false,
			overrideActive: false,
		});
		h.coordinator.setDurableEnabled(config({ enabled: true }));
		expect(h.coordinator.status()).toMatchObject({ autoSuppressed: true, overrideActive: false });
	});

	it('suppresses first native connect while virtual runtime is active before any page-visible reconnect', () => {
		const order: string[] = [];
		const h = makeCoordinator();
		const coordinator = createNativeRuntimeCoordinator({
			initialDurableConfig: config(),
			transition: (next) => order.push(`transition:${next.enabled}`),
			onNativeConnected: () => order.push('collision'),
			persistEnabled: h.persistEnabled,
		});

		coordinator.nativeConnected(native0);
		expect(order.slice(-2)).toEqual(['collision', 'transition:false']);
		expect(coordinator.status()).toMatchObject({ autoSuppressed: true, effectiveEnabled: false });
	});

	it('cancels collision deferred reconnect after coordinator makes suppression effective', () => {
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
			const coordinator = createNativeRuntimeCoordinator({
				initialDurableConfig: current,
				transition: (next) => runtime.transition(next),
				onNativeConnected: (gamepad) => runtime.handleNativeGamepadConnected(gamepad.index),
				persistEnabled: vi.fn(),
			});

			runtime.applyInput('Space', true);
			coordinator.nativeConnected(native1);
			expect(coordinator.status().effectiveEnabled).toBe(false);
			expect(lifecycle).toEqual(['connect:1', 'disconnect:1']);
			vi.runAllTimers();
			expect(lifecycle).toEqual(['connect:1', 'disconnect:1']);
		} finally {
			vi.useRealTimers();
		}
	});

	it('poll-before-event suppresses runtime and leaves later event unable to reconnect', () => {
		vi.useFakeTimers();
		try {
			const native: ({ id: string; index: number } | null)[] = [null, null];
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
				isReservedIndexOccupied: () => state.virtualIndex === 1 && native[1] !== null,
				onConnect: (index) => lifecycle.push(`connect:${snapshot(state, index).index}`),
				onDisconnect: (index) => lifecycle.push(`disconnect:${snapshot(state, index).index}`),
				exitPointerLock: vi.fn(),
				reconcileNavGuard: vi.fn(),
			});
			const coordinator = createNativeRuntimeCoordinator({
				initialDurableConfig: current,
				transition: (next) => runtime.transition(next),
				onNativeConnected: (gamepad) => runtime.handleNativeGamepadConnected(gamepad.index),
				persistEnabled: vi.fn(),
			});

			runtime.applyInput('Space', true);
			native[1] = native1;
			coordinator.reconcileNativeGamepads([native[1]]);
			coordinator.nativeConnected(native1);
			vi.runAllTimers();

			expect(coordinator.status().effectiveEnabled).toBe(false);
			expect(state.connected).toBe(false);
			expect(lifecycle).toEqual(['connect:1', 'disconnect:1']);
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps one local override through a second controller and restores durable intent on final disconnect', () => {
		const h = makeCoordinator();
		h.coordinator.nativeConnected(native0);
		h.coordinator.enableAnyway();
		h.coordinator.nativeConnected(native1);
		h.coordinator.nativeDisconnected(native0);
		expect(h.coordinator.status()).toMatchObject({ nativeCount: 1, overrideActive: true });

		h.coordinator.nativeDisconnected(native1);
		expect(h.coordinator.status()).toMatchObject({
			nativeCount: 0,
			overrideActive: false,
			effectiveEnabled: true,
		});
	});

	it('keeps durable broadcasts shared while explicit override remains document-local', () => {
		const first = makeCoordinator(config({ enabled: true }), [native0]);
		const second = makeCoordinator(config({ enabled: true }), [native0]);
		first.coordinator.enableAnyway();

		const broadcast = config({ enabled: true });
		first.coordinator.setDurableEnabled(broadcast);
		second.coordinator.setDurableEnabled(broadcast);

		expect(first.coordinator.status()).toMatchObject({
			overrideActive: true,
			effectiveEnabled: true,
		});
		expect(second.coordinator.status()).toMatchObject({
			overrideActive: false,
			autoSuppressed: true,
			effectiveEnabled: false,
		});
	});

	it('reconciles optimistic MAIN toggle to durable authority after worker rejection', () => {
		const h = makeCoordinator(config({ enabled: true }));
		// MAIN has applied its local toggle before bridge persistence settles.
		h.coordinator.setDurableEnabled(config({ enabled: false }));
		expect(h.coordinator.durableConfig().enabled).toBe(false);
		// Rejected worker mutation triggers bridge authority reread/repost.
		h.coordinator.setDurableEnabled(config({ enabled: true }));
		expect(h.coordinator.durableConfig().enabled).toBe(true);
		expect(h.coordinator.status().effectiveEnabled).toBe(true);
	});

	it('combines local durable false-to-true toggle with this document override only', () => {
		const h = makeCoordinator(config({ enabled: false }), [native0]);
		h.coordinator.toggle();

		expect(h.coordinator.durableConfig().enabled).toBe(true);
		expect(h.coordinator.status()).toMatchObject({ overrideActive: true, effectiveEnabled: true });
		expect(h.persistEnabled).toHaveBeenCalledExactlyOnceWith(true);

		h.coordinator.toggle();
		expect(h.coordinator.durableConfig().enabled).toBe(false);
		expect(h.coordinator.status()).toMatchObject({
			overrideActive: false,
			effectiveEnabled: false,
		});
		expect(h.persistEnabled).toHaveBeenLastCalledWith(false);
	});

	it('does not trigger a redundant runtime transition when a second physical pad connects while override is active', () => {
		const h = makeCoordinator(config({ enabled: true }), [native0]);
		h.coordinator.enableAnyway();
		const transitionsBeforeSecondPad = h.transitions.length;

		h.coordinator.nativeConnected(native1);
		expect(h.onNativeConnected).toHaveBeenCalledExactlyOnceWith(native1);
		expect(h.transitions).toHaveLength(transitionsBeforeSecondPad);
	});
});
