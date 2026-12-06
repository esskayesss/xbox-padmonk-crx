import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import { findFreeGamepadIndex, createGetGamepadsOverride } from '../src/core/gamepad-api';
import { createGamepadState, snapshot } from '../src/core/gamepad-state';
import { step } from '../src/core/mapper';
import { createRuntimeTransitionController } from '../src/content/runtime-transition';
import { createNativePadController } from '../src/content/native-pad';
import type { Config } from '../src/core/types';

function config(overrides: Partial<Config> = {}): Config {
	return {
		...DEFAULT_CONFIG,
		...overrides,
		bindings: overrides.bindings ?? { ...DEFAULT_CONFIG.bindings },
	};
}

function makeRuntime(initial = config(), indexes = [1, 2]) {
	let current = initial;
	let now = 100;
	const state = createGamepadState();
	const disconnects: Gamepad[] = [];
	const connects: Gamepad[] = [];
	const exitPointerLock = vi.fn();
	const reconcileNavGuard = vi.fn();
	const runtime = createRuntimeTransitionController({
		state,
		getConfig: () => current,
		setConfig: (next) => {
			current = next;
		},
		now: () => ++now,
		reserveIndex: () => indexes.shift() ?? 0,
		isReservedIndexOccupied: () => false,
		onConnect: (index) => connects.push(snapshot(state, index)),
		onDisconnect: (index) => disconnects.push(snapshot(state, index)),
		exitPointerLock,
		reconcileNavGuard,
	});
	return {
		state,
		runtime,
		getConfig: () => current,
		connects,
		disconnects,
		exitPointerLock,
		reconcileNavGuard,
	};
}

/** Native-pad controller wired only for collision callbacks (transitions ignored). */
function nativeCollisionOnly(onCollision: (index: number) => void) {
	return createNativePadController({
		initialDurableConfig: { ...DEFAULT_CONFIG, enabled: false },
		transition: () => undefined,
		onNativeConnected: (gamepad) => onCollision(gamepad.index),
	});
}

describe('runtime transition controller', () => {
	it('connects from an activation-only trusted edge', () => {
		const t = makeRuntime(
			config({ mouseLStickInput: 'KeyV', mouseLStickMode: 'toggle', bindings: {} }),
		);
		t.state.mouseLStickToggleOn = true;

		t.runtime.applyActivationInput();

		expect(t.state.connected).toBe(true);
		expect(t.state.virtualIndex).toBe(1);
		expect(t.connects).toHaveLength(1);
	});

	it('external disable clears held state, outputs, integrators, then disconnects once', () => {
		const t = makeRuntime();
		t.runtime.applyInput('KeyW', true);
		t.state.mouseDX = 12;
		t.state.mouseDY = -8;
		t.state.velX = 42;
		t.state.velY = -42;
		t.state.lastAimT = 99;
		t.state.axes[2] = 0.7;

		t.runtime.transition(config({ enabled: false }));

		expect(t.state.connected).toBe(false);
		expect(t.state.virtualIndex).toBeNull();
		expect(t.state.held.size).toBe(0);
		expect(t.state.buttons.every((value) => value === 0)).toBe(true);
		expect(Array.from(t.state.axes)).toEqual([0, 0, 0, 0]);
		expect(t.disconnects).toHaveLength(1);
		expect(t.disconnects[0]).toMatchObject({ index: 1, connected: false });
		expect(t.exitPointerLock).toHaveBeenCalledOnce();
		expect(t.reconcileNavGuard).toHaveBeenCalledOnce();

		t.runtime.transition(config({ enabled: false }));
		expect(t.disconnects).toHaveLength(1);
	});

	it('drops a held id when config reassigns it to structurally different action', () => {
		const t = makeRuntime(config({ bindings: { KeyW: { t: 'a', a: 1, v: -1 } } }));
		t.runtime.applyInput('KeyW', true);
		expect(t.state.axes[1]).toBe(-1);

		t.runtime.transition(config({ bindings: { KeyW: { t: 'b', i: 0 } } }));

		expect(t.state.held.has('KeyW')).toBe(false);
		expect(t.state.axes[1]).toBe(0);
		expect(t.state.buttons[0]).toBe(0);
		// New trusted press is required before reassigned A becomes active.
		t.runtime.applyInput('KeyW', true);
		expect(t.state.buttons[0]).toBe(1);
	});

	it('keeps held id when action remains structurally equal', () => {
		const binding = { t: 'b' as const, i: 0 };
		const t = makeRuntime(config({ bindings: { Space: binding } }));
		t.runtime.applyInput('Space', true);
		t.runtime.transition(config({ bindings: { Space: { ...binding } } }));
		expect(t.state.held.has('Space')).toBe(true);
		expect(t.state.buttons[0]).toBe(1);
	});

	it('re-enable resets state and connects eagerly without waiting for a mapped key', () => {
		const t = makeRuntime();
		t.runtime.applyInput('Space', true);
		t.runtime.transition(config({ enabled: false }));
		t.runtime.transition(config({ enabled: true }));

		expect(t.getConfig().enabled).toBe(true);
		expect(t.state.connected).toBe(true);
		expect(t.state.virtualIndex).toBe(2);
		expect(t.state.held.size).toBe(0);
		expect(t.state.buttons.every((value) => value === 0)).toBe(true);
		expect(Array.from(t.state.axes)).toEqual([0, 0, 0, 0]);
		expect(t.connects).toHaveLength(2);
	});

	it('disconnect advances state.timestamp on emitted disconnect snapshot', () => {
		const t = makeRuntime();
		t.runtime.applyInput('Space', true);
		const connectTs = t.connects[0]!.timestamp;

		t.runtime.transition(config({ enabled: false }));

		expect(t.disconnects).toHaveLength(1);
		expect(t.disconnects[0]!.timestamp).toBeGreaterThan(connectTs);
	});

	it('transition cancels deferred native-collision reconnect timer', () => {
		vi.useFakeTimers();
		try {
			const t = makeRuntime();
			t.runtime.applyInput('Space', true);
			t.runtime.handleNativeGamepadConnected(t.state.virtualIndex!);
			expect(t.disconnects).toHaveLength(1);

			// Disabling and re-enabling before setTimeout(0) cancels the stale timer.
			t.runtime.transition(config({ enabled: false }));
			vi.advanceTimersByTime(10);
			expect(t.state.connected).toBe(false);
			expect(t.connects).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('releases pointer lock and reevaluates nav guard on relevant config changes', () => {
		const t = makeRuntime(config({ lockPointerOnClick: true }));
		t.runtime.transition(config({ lockPointerOnClick: false }));
		expect(t.exitPointerLock).toHaveBeenCalledOnce();
		expect(t.reconcileNavGuard).toHaveBeenCalledOnce();

		t.runtime.transition(config({ bindings: { Mouse3: { t: 'b', i: 0 } } }));
		expect(t.reconcileNavGuard).toHaveBeenCalledTimes(2);
	});

	it('clears release state even after disable or binding removal', () => {
		const t = makeRuntime();
		t.state.held.add('KeyW');
		t.runtime.transition(config({ enabled: false }));
		t.state.held.add('KeyW');
		t.runtime.applyInput('KeyW', false);
		expect(t.state.held.has('KeyW')).toBe(false);

		t.runtime.transition(config({ enabled: true, bindings: { Space: { t: 'b', i: 0 } } }));
		t.state.held.add('KeyW');
		t.runtime.applyInput('KeyW', false);
		expect(t.state.held.has('KeyW')).toBe(false);
	});

	it('trusted native collision claims RAF fallback before grace expiry', () => {
		vi.useFakeTimers();
		const native: (Gamepad | null)[] = [{ id: 'native-0' } as Gamepad, null];
		let current = config({ bindings: { Space: { t: 'b', i: 0 } } });
		const state = createGamepadState();
		const events: string[] = [];
		const runtime = createRuntimeTransitionController({
			state,
			getConfig: () => current,
			setConfig: (next) => {
				current = next;
			},
			now: () => 1,
			reserveIndex: () => findFreeGamepadIndex(native),
			isReservedIndexOccupied: () => {
				if (state.virtualIndex === null) return false;
				const nativePad = native[state.virtualIndex];
				return nativePad !== null && nativePad !== undefined;
			},
			onDisconnect: (index) => events.push(`disconnect:${snapshot(state, index).index}`),
			onConnect: (index) => events.push(`connect:${snapshot(state, index).index}`),
			exitPointerLock: vi.fn(),
			reconcileNavGuard: vi.fn(),
		});

		try {
			runtime.applyInput('Space', true);
			expect(state.virtualIndex).toBe(1);
			native[1] = { id: 'native-1' } as Gamepad;
			runtime.monitorNativeGamepads();
			vi.advanceTimersByTime(149);
			expect(events).toEqual(['connect:1']);
			const eventsCoordinator = nativeCollisionOnly((index) =>
				runtime.handleNativeGamepadConnected(index),
			);

			expect(
				eventsCoordinator.handleConnected({
					isTrusted: true,
					gamepad: { id: 'native-1', index: 1 },
				}),
			).toBe(true);
			expect(events).toEqual(['connect:1', 'disconnect:1']);
			events.push('native:connected'); // original browser event finishes propagation
			vi.advanceTimersByTime(150);

			expect(events).toEqual(['connect:1', 'disconnect:1', 'native:connected', 'connect:2']);
			expect(state.virtualIndex).toBe(2);
			vi.advanceTimersByTime(500);
			expect(events).toEqual(['connect:1', 'disconnect:1', 'native:connected', 'connect:2']);
		} finally {
			vi.useRealTimers();
		}
	});

	it('untrusted native gamepad event cannot change reservation or emit lifecycle', () => {
		const t = makeRuntime(config({ bindings: { Space: { t: 'b', i: 0 } } }));
		t.runtime.applyInput('Space', true);
		const coordinator = nativeCollisionOnly((index) =>
			t.runtime.handleNativeGamepadConnected(index),
		);

		expect(
			coordinator.handleConnected({
				isTrusted: false,
				gamepad: { id: 'synthetic-native', index: t.state.virtualIndex! },
			}),
		).toBe(false);
		expect(t.state.virtualIndex).toBe(1);
		expect(t.state.connected).toBe(true);
		expect(t.disconnects).toHaveLength(0);
		expect(t.connects).toHaveLength(1);
	});

	it('RAF fallback relocates once when no trusted native event arrives', () => {
		vi.useFakeTimers();
		try {
			const native: (Gamepad | null)[] = [{ id: 'native-0' } as Gamepad, null];
			let current = config({ bindings: { Space: { t: 'b', i: 0 } } });
			const state = createGamepadState();
			const events: string[] = [];
			const runtime = createRuntimeTransitionController({
				state,
				getConfig: () => current,
				setConfig: (next) => {
					current = next;
				},
				now: () => 1,
				reserveIndex: () => findFreeGamepadIndex(native),
				isReservedIndexOccupied: () => {
					if (state.virtualIndex === null) return false;
					const nativePad = native[state.virtualIndex];
					return nativePad !== null && nativePad !== undefined;
				},
				onDisconnect: (index) => events.push(`disconnect:${index}`),
				onConnect: (index) => events.push(`connect:${index}`),
				exitPointerLock: vi.fn(),
				reconcileNavGuard: vi.fn(),
			});
			const getter = createGetGamepadsOverride({ native: () => native.slice(), state });

			runtime.applyInput('Space', true);
			native[1] = { id: 'native-1' } as Gamepad;
			expect(getter()).toEqual(native);
			expect(getter()).toEqual(native); // getter never schedules relocation
			expect(events).toEqual(['connect:1']);
			runtime.monitorNativeGamepads();
			runtime.monitorNativeGamepads(); // RAF samples coalesce one fallback
			vi.advanceTimersByTime(149);
			expect(events).toEqual(['connect:1']);
			vi.advanceTimersByTime(1);
			expect(events).toEqual(['connect:1', 'disconnect:1', 'connect:2']);
			expect(state.virtualIndex).toBe(2);
			vi.advanceTimersByTime(500);
			expect(events).toEqual(['connect:1', 'disconnect:1', 'connect:2']);
		} finally {
			vi.useRealTimers();
		}
	});

	it('applyInput and transition do not perturb mouse dtMs integration or velocity mid-aim', () => {
		let now = 100;
		let current = config({ smoothing: 0 });
		const state = createGamepadState();
		const runtime = createRuntimeTransitionController({
			state,
			getConfig: () => current,
			setConfig: (next) => {
				current = next;
			},
			now: () => now,
			reserveIndex: () => 0,
			isReservedIndexOccupied: () => false,
			onConnect: vi.fn(),
			onDisconnect: vi.fn(),
			exitPointerLock: vi.fn(),
			reconcileNavGuard: vi.fn(),
		});

		const baseline = createGamepadState();

		// Frame 1 at t=100
		state.mouseDX = 16;
		step(current, state, now);
		baseline.mouseDX = 16;
		step(current, baseline, now);
		const frame1Rx = state.axes[2];
		expect(state.lastAimT).toBe(100);

		// Pending mouse motion + click 0.2ms later + sensitivity tweak 0.4ms later
		state.mouseDX = 16;
		now = 100.2;
		runtime.applyInput('Mouse0', true);
		expect(state.buttons[7]).toBe(1);
		expect(state.lastAimT).toBe(100);
		expect(state.mouseDX).toBe(16);
		expect(state.axes[2]).toBe(frame1Rx);

		now = 100.4;
		runtime.transition(config({ smoothing: 0, sensitivity: current.sensitivity }));
		expect(state.lastAimT).toBe(100);
		expect(state.mouseDX).toBe(16);

		now = 100.6;
		runtime.applyInput('Mouse0', false);
		expect(state.buttons[7]).toBe(0);
		expect(state.lastAimT).toBe(100);

		// Frame 2 at t=116.6667 (true 60Hz interval) matches unperturbed baseline exactly
		now = 100 + 1000 / 60;
		step(current, state, now);
		baseline.mouseDX = 16;
		step(current, baseline, now);
		expect(state.axes[2]).toBeCloseTo(baseline.axes[2], 6);
		expect(state.velX).toBeCloseTo(baseline.velX, 6);
	});

	it('activation edge and release clear stale aim integrator on RStick <-> Mouse→LStick switch', () => {
		let now = 100;
		let current = config({
			mouseLStickInput: 'KeyV',
			mouseLStickMode: 'toggle',
			smoothing: 0.5,
			bindings: { Space: { t: 'b', i: 0 } },
		});
		const state = createGamepadState();
		const runtime = createRuntimeTransitionController({
			state,
			getConfig: () => current,
			setConfig: (next) => {
				current = next;
			},
			now: () => now,
			reserveIndex: () => 0,
			isReservedIndexOccupied: () => false,
			onConnect: vi.fn(),
			onDisconnect: vi.fn(),
			exitPointerLock: vi.fn(),
			reconcileNavGuard: vi.fn(),
		});

		state.mouseDX = 60;
		step(current, state, now);
		expect(state.velX).toBeGreaterThan(0);
		expect(state.axes[2]).toBeGreaterThan(0);

		// Toggle into Mouse→LStick
		now = 105;
		state.mouseLStickToggleOn = true;
		runtime.applyActivationInput();
		expect(state.velX).toBe(0);
		expect(state.axes[0]).toBe(0);
		expect(state.axes[2]).toBe(0);

		// Move Mouse→LStick, then toggle back to RStick
		now = 116;
		state.mouseDX = 60;
		step(current, state, now);
		expect(state.axes[0]).toBeGreaterThan(0);

		now = 120;
		state.mouseLStickToggleOn = false;
		runtime.applyActivationInput();
		expect(state.velX).toBe(0);
		expect(state.axes[0]).toBe(0);
		expect(state.axes[2]).toBe(0);
	});
});
