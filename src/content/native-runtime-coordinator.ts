// Per-document native-pad runtime coordinator.
//
// Durable enabled intent can broadcast across documents. Native suppression and
// any pending deferred reconnect belong only to this injected document/frame;
// no cross-frame or all_frames coordination exists here.

import type { Config } from '../core/types';
import {
	createNativeGamepadSuppressionPolicy,
	type NativeGamepadIdentity,
	type NativeSuppressionStatus,
} from './native-gamepad-suppression';

export interface NativeRuntimeCoordinator {
	/** Durable preference from bridge hydration/storage broadcasts only. */
	setDurableEnabled(config: Config): void;
	/** Explicit local toggle-combo intent. */
	toggle(): void;
	/** Explicit local overlay consent for current native-controller epoch. */
	enableAnyway(): void;
	/** Trusted native lifecycle event: collision first, then suppression sync. */
	nativeConnected(gamepad: NativeGamepadIdentity): void;
	nativeDisconnected(gamepad: NativeGamepadIdentity): void;
	/** Captured-native polling fallback; not Event.isTrusted filtering. */
	reconcileNativeGamepads(gamepads: Iterable<NativeGamepadIdentity | null | undefined>): void;
	status(): NativeSuppressionStatus;
	durableConfig(): Config;
}

export interface NativeRuntimeCoordinatorOptions {
	initialDurableConfig: Config;
	initialNativeGamepads?: Iterable<NativeGamepadIdentity | null | undefined>;
	/** Apply effective config to runtime transition owner. */
	transition(config: Config): void;
	/** Preserve capture collision ordering before suppression transition. */
	onNativeConnected(gamepad: NativeGamepadIdentity): void;
	/** Persist only explicit local durable preference changes. */
	persistEnabled(enabled: boolean): void;
}

/**
 * Keep document-local native epoch state separate from shared durable intent.
 * Storage hydration/broadcast never creates override consent; only local toggle
 * or Enable Anyway may do that.
 */
export function createNativeRuntimeCoordinator(
	options: NativeRuntimeCoordinatorOptions,
): NativeRuntimeCoordinator {
	const suppression = createNativeGamepadSuppressionPolicy();
	let durableConfig = options.initialDurableConfig;

	function effectiveConfig(): Config {
		return {
			...durableConfig,
			enabled: suppression.status(durableConfig.enabled).effectiveEnabled,
		};
	}

	function syncRuntime(): void {
		options.transition(effectiveConfig());
	}

	function statusChanged(a: NativeSuppressionStatus, b: NativeSuppressionStatus): boolean {
		return (
			a.inNativeEpoch !== b.inNativeEpoch ||
			a.overrideActive !== b.overrideActive ||
			a.autoSuppressed !== b.autoSuppressed ||
			a.effectiveEnabled !== b.effectiveEnabled
		);
	}

	function setDurableEnabled(config: Config): void {
		const previous = durableConfig;
		durableConfig = config;
		// Broadcast/hydration is intent-only. false may revoke a local override;
		// true intentionally leaves other documents auto-suppressed.
		suppression.durableEnabledChanged(previous.enabled, config.enabled);
		syncRuntime();
	}

	function enableDuringNativeEpoch(): void {
		if (!suppression.status(durableConfig.enabled).inNativeEpoch) return;
		if (!durableConfig.enabled) {
			durableConfig = { ...durableConfig, enabled: true };
			suppression.durableEnabledChanged(false, true);
			// One local intent does both operations: durable preference plus this
			// document's explicit epoch override. Remote documents only get durable true.
			suppression.enableAnyway(true);
			syncRuntime();
			options.persistEnabled(true);
			return;
		}
		if (suppression.enableAnyway(true)) syncRuntime();
	}

	function toggle(): void {
		const status = suppression.status(durableConfig.enabled);
		if (status.inNativeEpoch) {
			if (status.autoSuppressed || !durableConfig.enabled) {
				enableDuringNativeEpoch();
				return;
			}
			// Override-active local toggle off durably disables and revokes override.
			const next = { ...durableConfig, enabled: false };
			setDurableEnabled(next);
			options.persistEnabled(false);
			return;
		}

		const next = { ...durableConfig, enabled: !durableConfig.enabled };
		setDurableEnabled(next);
		options.persistEnabled(next.enabled);
	}

	function nativeConnected(gamepad: NativeGamepadIdentity): void {
		options.onNativeConnected(gamepad);
		const before = suppression.status(durableConfig.enabled);
		const policyChanged = suppression.nativeConnected(gamepad);
		const after = suppression.status(durableConfig.enabled);
		if (policyChanged && statusChanged(before, after)) syncRuntime();
	}

	function nativeDisconnected(gamepad: NativeGamepadIdentity): void {
		const before = suppression.status(durableConfig.enabled);
		const policyChanged = suppression.nativeDisconnected(gamepad);
		const after = suppression.status(durableConfig.enabled);
		if (policyChanged && statusChanged(before, after)) syncRuntime();
	}

	function reconcileNativeGamepads(
		gamepads: Iterable<NativeGamepadIdentity | null | undefined>,
	): void {
		const before = suppression.status(durableConfig.enabled);
		const policyChanged = suppression.reconcile(gamepads);
		const after = suppression.status(durableConfig.enabled);
		if (policyChanged && statusChanged(before, after)) syncRuntime();
	}

	if (options.initialNativeGamepads) suppression.reconcile(options.initialNativeGamepads);
	syncRuntime();

	return {
		setDurableEnabled,
		toggle,
		enableAnyway: enableDuringNativeEpoch,
		nativeConnected,
		nativeDisconnected,
		reconcileNativeGamepads,
		status: () => suppression.status(durableConfig.enabled),
		durableConfig: () => durableConfig,
	};
}
