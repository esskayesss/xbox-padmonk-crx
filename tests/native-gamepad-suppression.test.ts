import { describe, expect, it, vi } from 'vitest';
import { GAMEPAD_ID } from '../src/core/constants';
import { createGamepadEventCoordinator } from '../src/content/gamepad-event-coordinator';
import { createNativeGamepadSuppressionPolicy } from '../src/content/native-gamepad-suppression';

const native0 = { id: 'native-0', index: 0 };
const native1 = { id: 'native-1', index: 1 };

describe('native gamepad soft suppression', () => {
	it('seeds captured native pads and does not mutate durable enabled intent', () => {
		const policy = createNativeGamepadSuppressionPolicy();
		const durableEnabled = true;

		policy.reconcile([native0]);

		expect(durableEnabled).toBe(true);
		expect(policy.status(durableEnabled)).toMatchObject({
			nativeCount: 1,
			autoSuppressed: true,
			effectiveEnabled: false,
		});
	});

	it('allows one epoch override across multiple native controllers, then resets on final disconnect', () => {
		const policy = createNativeGamepadSuppressionPolicy();
		policy.nativeConnected(native0);
		expect(policy.enableAnyway(true)).toBe(true);
		expect(policy.status(true)).toMatchObject({ overrideActive: true, effectiveEnabled: true });

		policy.nativeConnected(native1);
		policy.nativeDisconnected(native0);
		expect(policy.status(true)).toMatchObject({
			nativeCount: 1,
			overrideActive: true,
			effectiveEnabled: true,
		});

		policy.nativeDisconnected(native1);
		expect(policy.status(true)).toMatchObject({
			nativeCount: 0,
			overrideActive: false,
			effectiveEnabled: true,
		});
	});

	it('keeps durable broadcasts intent-only: true never enables an epoch override; false revokes one', () => {
		const policy = createNativeGamepadSuppressionPolicy();
		policy.nativeConnected(native0);
		policy.durableEnabledChanged(false, true);
		expect(policy.status(true)).toMatchObject({ autoSuppressed: true, overrideActive: false });

		policy.enableAnyway(true);
		policy.durableEnabledChanged(true, true);
		expect(policy.status(true)).toMatchObject({ overrideActive: true, effectiveEnabled: true });
		policy.durableEnabledChanged(true, false);
		expect(policy.status(false)).toMatchObject({ overrideActive: false, effectiveEnabled: false });
	});

	it('ignores padmonk snapshots and reconciles missed native events from polling', () => {
		const policy = createNativeGamepadSuppressionPolicy();
		expect(policy.nativeConnected({ id: GAMEPAD_ID, index: 0 })).toBe(false);
		expect(policy.status(true).nativeCount).toBe(0);

		policy.reconcile([null, native1]);
		expect(policy.status(true)).toMatchObject({ nativeCount: 1, autoSuppressed: true });
		policy.reconcile([]);
		expect(policy.status(true)).toMatchObject({ nativeCount: 0, effectiveEnabled: true });
	});

	it('keeps document policy instances isolated', () => {
		const first = createNativeGamepadSuppressionPolicy();
		const second = createNativeGamepadSuppressionPolicy();
		first.nativeConnected(native0);
		first.enableAnyway(true);

		expect(first.status(true)).toMatchObject({ nativeCount: 1, effectiveEnabled: true });
		expect(second.status(true)).toMatchObject({ nativeCount: 0, effectiveEnabled: true });
	});
});

describe('trusted native gamepad coordinator', () => {
	it('forwards trusted physical connect/disconnect and polling, rejects synthetic padmonk events', () => {
		const onNativeConnected = vi.fn();
		const onNativeDisconnected = vi.fn();
		const onNativeReconciled = vi.fn();
		const coordinator = createGamepadEventCoordinator({
			onNativeConnected,
			onNativeDisconnected,
			onNativeReconciled,
		});

		expect(coordinator.handleNativeConnected({ isTrusted: true, gamepad: native0 })).toBe(true);
		expect(coordinator.handleNativeDisconnected({ isTrusted: true, gamepad: native0 })).toBe(true);
		expect(
			coordinator.handleNativeConnected({
				isTrusted: true,
				gamepad: { id: GAMEPAD_ID, index: 0 },
			}),
		).toBe(false);
		expect(coordinator.handleNativeDisconnected({ isTrusted: false, gamepad: native0 })).toBe(
			false,
		);
		coordinator.reconcileNativeGamepads([native1, null]);

		expect(onNativeConnected).toHaveBeenCalledWith(native0);
		expect(onNativeDisconnected).toHaveBeenCalledWith(native0);
		expect(onNativeReconciled).toHaveBeenCalledWith([native1, null]);
	});
});
