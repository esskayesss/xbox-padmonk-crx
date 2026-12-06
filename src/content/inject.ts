// padmonk inject.ts — MAIN-world input/gamepad driver (runs at document_start).
//
// ZERO Svelte, ZERO Shadow DOM, ZERO asset URLs, ZERO privileged RPCs. This
// world only:
//   - patches navigator.getGamepads so the page sees the virtual Xbox pad,
//   - runs the per-frame mapper over keyboard/mouse state (paused while off),
//   - owns pointer lock, the native-pad epoch machine, and the nav guard,
//   - yields to native mouse & keyboard whenever the SITE holds pointer lock,
//   - mirrors read-only status to the ISOLATED bridge, which owns the UI,
//     trusted shortcuts, and every durable mutation.
// A `teardown` message (extension reload/invalidation) stops everything and
// restores the native Gamepad API.

import { normalizeConfig } from '../core/config';
import { isBareEscapeCombo, resolveUnlockCombo } from '../core/fields';
import { isActiveGamePath } from '../core/game-route';
import { supportsRightControlUnlock } from '../shared/keyboard-layout';
import {
	createGetGamepadsOverride,
	findFreeGamepadIndex,
	makeGamepadConnectedEvent,
	makeGamepadDisconnectedEvent,
} from '../core/gamepad-api';
import { clearInputs, clearMouseAim, createGamepadState, snapshot } from '../core/gamepad-state';
import { isMouseLStickActive, step, syncInputs } from '../core/mapper';
import type { Config } from '../core/types';
import { isPadm0nkUiEvent } from '../ui/shadow-host';
import type { MainDiagnosticsSnapshot } from '../shared/diagnostics';
import {
	epochFields,
	parseToMain,
	wrapFromMain,
	type FromMainMessage,
	type MainStatus,
} from './bridge-protocol';
import { installInputCapture } from './input-capture';
import {
	createNativePadController,
	type NativeGamepadEvent,
	type NativePadController,
} from './native-pad';
import {
	hasNavMouseInput,
	installNavGuard,
	isNavMouseInputActive,
	navButtonForDirection,
	shouldArmNavGuard,
	type NavButtonId,
	type NavDirection,
} from './nav-guard';
import { createPointerLockCoordinator } from './pointer-lock';
import { createRuntimeTransitionController } from './runtime-transition';
import {
	findStreamReadyButton,
	hasBlockingPageDialog,
	isEditableEventTarget,
	isInteractiveClickTarget,
} from './surface-gate';

declare global {
	interface Window {
		__padmonkInstalled?: boolean;
	}
}

if (!window.__padmonkInstalled) {
	window.__padmonkInstalled = true;
	main();
}

function newChannelId(): string {
	try {
		return crypto.randomUUID();
	} catch {
		return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
	}
}

function main(): void {
	const channel = newChannelId();
	const state = createGamepadState();
	// Inert until the bridge posts resolved durable config.
	const initialDurableConfig: Config = { ...normalizeConfig(undefined), enabled: false };
	let config: Config = { ...initialDurableConfig };
	let gotConfig = false;
	let overlayOpen = false;
	let pointerLocked = false;
	let profileId: string | null = null;
	let tornDown = false;
	let rafHandle: number | null = null;
	let escapeReleaseTimer: ReturnType<typeof setTimeout> | null = null;
	let readyTimers: ReturnType<typeof setTimeout>[] = [];
	// Assigned below; status publishing waits until the epoch machine exists.
	let nativePad: NativePadController | null = null;

	const nativeGetGamepads = navigator.getGamepads?.bind(navigator) ?? null;
	const readNative = (): (Gamepad | null)[] =>
		nativeGetGamepads ? Array.from(nativeGetGamepads(), (pad) => pad ?? null) : [];
	const override = createGetGamepadsOverride({ native: nativeGetGamepads, state });

	// --- Status mirror (MAIN → ISOLATED, read-only) ----------------------------
	let lastStatusJson = '';
	function post(message: FromMainMessage): void {
		window.postMessage(wrapFromMain(message), '*');
	}
	function currentStatus(pad: NativePadController): MainStatus {
		return {
			...epochFields(pad.status()),
			mouseLStickActive: isMouseLStickActive(config, state),
			pointerLocked,
			yieldingToSite: yieldingToSite(),
			padConnected: state.connected,
		};
	}
	function publishStatus(force = false): void {
		if (tornDown || !nativePad) return;
		const status = currentStatus(nativePad);
		const json = JSON.stringify(status);
		if (!force && json === lastStatusJson) return;
		lastStatusJson = json;
		post({ kind: 'status', channel, status });
	}

	// --- Pointer lock ------------------------------------------------------------
	const platformHasRightCtrl = supportsRightControlUnlock();
	const effectiveUnlockCombo = () =>
		resolveUnlockCombo(
			config.unlockCombo,
			platformHasRightCtrl &&
				!config.bindings.ControlRight &&
				config.mouseLStickInput !== 'ControlRight',
		);
	const pointerLock = createPointerLockCoordinator({
		canRequestLock: () =>
			config.enabled &&
			config.lockPointerOnClick &&
			!overlayOpen &&
			!hasBlockingPageDialog(document),
		useRawMouseInput: () => config.rawMouseInput,
	});
	/** Site-owned pointer lock = native mouse & keyboard mode: never double-drive. */
	function yieldingToSite(): boolean {
		return pointerLocked && !pointerLock.ownsLock();
	}

	// --- Input edges -------------------------------------------------------------
	function resetMouseLStickLatch(): void {
		state.mouseLStickToggleOn = false;
		state.mouseLStickHoldDown = false;
	}

	function applyActivation(id: string, down: boolean): boolean {
		if (!config.mouseLStickInput || id !== config.mouseLStickInput) return false;
		if (config.mouseLStickMode === 'hold') {
			state.mouseLStickHoldDown = down;
		} else if (down) {
			// Toggle flips only on fresh non-repeat downs (capture already filters repeat).
			state.mouseLStickToggleOn = !state.mouseLStickToggleOn;
		}
		publishStatus();
		return true;
	}

	let lastRawNavDownAt = -Infinity;
	function apply(id: string, down: boolean, source: 'raw' | 'nav-fallback' = 'raw'): void {
		const activated = applyActivation(id, down);
		const controllerBound = Boolean(config.bindings[id]);
		runtime.applyInput(id, down);
		if (activated && down && !controllerBound) runtime.applyActivationInput();
		if (source === 'raw' && down && (id === 'Mouse3' || id === 'Mouse4')) {
			lastRawNavDownAt = performance.now();
		}
	}

	// --- Nav guard (Mouse3/Mouse4 back/forward neutralizer) ---------------------
	// One release timer per nav button: binding both Mouse3 and Mouse4 must never
	// strand the first one held when the second pulses.
	const navFallbackReleaseTimers = new Map<NavButtonId, ReturnType<typeof setTimeout>>();
	function pulseNavButtonFallback(direction: NavDirection): void {
		// A trusted raw edge is authoritative; the history sentinel is fallback only.
		if (performance.now() - lastRawNavDownAt < 250) return;
		const id = navButtonForDirection(direction, (button) =>
			isNavMouseInputActive(button, config.bindings, config.mouseLStickInput),
		);
		if (!id) return;
		const pending = navFallbackReleaseTimers.get(id);
		if (pending !== undefined) clearTimeout(pending);
		apply(id, true, 'nav-fallback');
		// A Hold-mode activation needs a perceptible hold; a controller tap does not.
		const holdMs = id === config.mouseLStickInput && config.mouseLStickMode === 'hold' ? 250 : 60;
		navFallbackReleaseTimers.set(
			id,
			setTimeout(() => {
				navFallbackReleaseTimers.delete(id);
				apply(id, false, 'nav-fallback');
			}, holdMs),
		);
	}
	const navGuard = installNavGuard({ onNavInput: pulseNavButtonFallback });
	function updateNavGuard(): void {
		const navButtonBound = hasNavMouseInput(config.bindings, config.mouseLStickInput);
		const armed = shouldArmNavGuard({
			enabled: config.enabled,
			navButtonBound,
			pointerLocked: pointerLocked && !yieldingToSite(),
		});
		if (armed) navGuard.arm();
		else navGuard.disarm();
	}

	// --- Runtime + native pad ----------------------------------------------------
	const runtime = createRuntimeTransitionController({
		state,
		getConfig: () => config,
		setConfig: (next) => {
			// Toggle latch is bind-scoped: clear when activation bind/mode changes.
			if (
				config.mouseLStickInput !== next.mouseLStickInput ||
				config.mouseLStickMode !== next.mouseLStickMode ||
				!next.mouseLStickInput
			) {
				resetMouseLStickLatch();
			}
			config = next;
		},
		now: () => performance.now(),
		reserveIndex: () => findFreeGamepadIndex(readNative()),
		isReservedIndexOccupied: () =>
			state.virtualIndex !== null && readNative()[state.virtualIndex] != null,
		onConnect: (index) => {
			window.dispatchEvent(makeGamepadConnectedEvent(snapshot(state, index)));
			publishStatus();
		},
		onDisconnect: (index) => {
			window.dispatchEvent(makeGamepadDisconnectedEvent(snapshot(state, index)));
			publishStatus();
		},
		exitPointerLock: () => pointerLock.exitOwnLock(),
		reconcileNavGuard: updateNavGuard,
	});

	const pad = createNativePadController({
		initialDurableConfig,
		initialNativeGamepads: readNative(),
		transition: (next) => {
			runtime.transition(next);
			ensureLoop();
		},
		onNativeConnected: (gamepad) => runtime.handleNativeGamepadConnected(gamepad.index),
		onStatusChange: () => publishStatus(),
	});
	nativePad = pad;

	// --- Frame loop (runs only while the pad is live) ---------------------------
	const clickedReadyDialogs = new WeakSet<Element>();
	let lastDialogCheckAt = 0;
	function reconcileStreamDialogs(frameNow: number): void {
		if (frameNow - lastDialogCheckAt < 250) return;
		lastDialogCheckAt = frameNow;
		if (isActiveGamePath(location.pathname)) {
			const ready = findStreamReadyButton(document);
			if (ready && !clickedReadyDialogs.has(ready.dialog)) {
				clickedReadyDialogs.add(ready.dialog);
				try {
					ready.button.click();
				} catch {
					/* ignore synthetic click failure */
				}
			}
		}
		// Never leave the user trapped behind pointer lock when a page modal appears.
		if (pointerLock.ownsLock() && hasBlockingPageDialog(document)) {
			pointerLock.exitOwnLock();
		}
	}

	function loop(frameNow: number): void {
		rafHandle = null;
		if (tornDown) return;
		// Browsers may miss lifecycle events while backgrounded; polling reconciles.
		pad.reconcile(readNative());
		if (!config.enabled && !state.connected) return; // paused while off
		step(config, state, frameNow);
		runtime.monitorNativeGamepads();
		if (config.enabled) reconcileStreamDialogs(frameNow);
		rafHandle = requestAnimationFrame(loop);
	}
	function ensureLoop(): void {
		if (tornDown || rafHandle !== null) return;
		if (config.enabled || state.connected) rafHandle = requestAnimationFrame(loop);
	}

	const onGamepadConnected = (event: Event): void => {
		pad.handleConnected(event as unknown as NativeGamepadEvent);
	};
	const onGamepadDisconnected = (event: Event): void => {
		pad.handleDisconnected(event as unknown as NativeGamepadEvent);
	};
	// Paused loop cannot poll: re-sync native pads when the document returns.
	const onVisible = (): void => {
		if (document.visibilityState === 'visible') pad.reconcile(readNative());
	};
	const onFullscreenChange = (): void => {
		pointerLock.handleFullscreenChange();
	};
	window.addEventListener('gamepadconnected', onGamepadConnected, true);
	window.addEventListener('gamepaddisconnected', onGamepadDisconnected, true);
	document.addEventListener('visibilitychange', onVisible, true);
	document.addEventListener('fullscreenchange', onFullscreenChange, true);
	document.addEventListener('webkitfullscreenchange', onFullscreenChange, true);

	// Listener exists before replacement: the page sees a native collision only
	// after runtime can relocate the virtual pad through controlled callbacks.
	const ownGetGamepads = Object.getOwnPropertyDescriptor(navigator, 'getGamepads');
	const ownWebkitGetGamepads = Object.getOwnPropertyDescriptor(navigator, 'webkitGetGamepads');
	try {
		for (const key of ['getGamepads', 'webkitGetGamepads']) {
			Object.defineProperty(navigator, key, {
				configurable: true,
				enumerable: true,
				value: override,
			});
		}
	} catch {
		/* page refused getGamepads override */
	}
	function restoreNavigator(): void {
		for (const [key, own] of [
			['getGamepads', ownGetGamepads],
			['webkitGetGamepads', ownWebkitGetGamepads],
		] as const) {
			try {
				if (own) Object.defineProperty(navigator, key, own);
				else delete (navigator as unknown as Record<string, unknown>)[key];
			} catch {
				/* ignore */
			}
		}
	}

	// --- Overlay visibility (from ISOLATED) --------------------------------------
	function setOverlayOpen(open: boolean): void {
		if (overlayOpen === open) return;
		overlayOpen = open;
		if (open) {
			pointerLock.cancelPending();
			// Opening Padmonk's interactive overlay is the one documented case that
			// releases any lock: locked-pointer clicks retarget to <html>, which would
			// leave the overlay unreachable.
			if (document.pointerLockElement) {
				try {
					document.exitPointerLock?.();
				} catch {
					/* ignore */
				}
			}
		}
	}

	function diagnostics(): MainDiagnosticsSnapshot {
		const fullscreen =
			document.fullscreenElement ??
			(document as Document & { webkitFullscreenElement?: Element | null })
				.webkitFullscreenElement ??
			null;
		return {
			virtualPad: { connected: state.connected, virtualIndex: state.virtualIndex },
			effectiveEnabled: config.enabled,
			nativeSuppressed: pad.status().autoSuppressed,
			yieldingToSite: yieldingToSite(),
			pointerLock: pointerLock.getDiagnostics(),
			blockingDialogVisible: hasBlockingPageDialog(document),
			fullscreenActive: fullscreen !== null,
			overlayOpen,
		};
	}

	// --- Bridge channel (ISOLATED → MAIN) ----------------------------------------
	const onMessage = (event: MessageEvent): void => {
		if (event.source !== window || tornDown) return;
		const message = parseToMain(event.data);
		if (!message) return;
		switch (message.kind) {
			case 'config': {
				gotConfig = true;
				const raw = message.config as Record<string, unknown>;
				const nextProfileId = typeof raw.profileId === 'string' ? raw.profileId : null;
				// Profile switch clears the Toggle latch even when the activation bind matches.
				if (profileId !== null && nextProfileId !== profileId) resetMouseLStickLatch();
				profileId = nextProfileId;
				pad.setDurable(normalizeConfig(raw), message.enableAnyway);
				publishStatus(true);
				return;
			}
			case 'overlay':
				setOverlayOpen(message.open);
				return;
			case 'release-pointer-lock':
				pointerLock.exitOwnLock();
				return;
			case 'get-diagnostics':
				post({
					kind: 'diagnostics',
					channel,
					requestId: message.requestId,
					snapshot: diagnostics(),
				});
				return;
			case 'teardown':
				teardown();
				return;
		}
	};
	window.addEventListener('message', onMessage);

	// --- DOM capture ---------------------------------------------------------------
	const uninstallCapture = installInputCapture({
		getConfig: () => config,
		// Activation is not a controller Action, but still swallows + receives edges.
		isBound: (id) => Boolean(config.bindings[id]) || id === config.mouseLStickInput,
		apply,
		isYieldingToSite: yieldingToSite,
		isUiEvent: isPadm0nkUiEvent,
		isEditableTarget: (e) => isEditableEventTarget(e, document),
		hasBlockingDialog: () => overlayOpen || hasBlockingPageDialog(document),
		isInteractiveClickTarget: (e) => isInteractiveClickTarget(e),
		schedulePointerLock: () => pointerLock.scheduleDeferredLock(),
		cancelPendingPointerLock: () => pointerLock.cancelPending(),
		onPointerLockError: () => pointerLock.handlePointerLockError(),
		addMouseDelta: (dx, dy) => {
			state.mouseDX += dx;
			state.mouseDY += dy;
		},
		clearInputs: () => {
			// Blur/hidden: drop held keys + Hold activation; keep Toggle latch.
			clearInputs(state);
			if (config.enabled) syncInputs(config, state, performance.now());
			publishStatus();
		},
		onPointerLockChange: () => {
			pointerLocked = pointerLock.handlePointerLockChange();
			if (!pointerLocked || yieldingToSite()) {
				// Lock loss or native MNK: residual velocity must not coast the stick and
				// held gameplay inputs must not stay pressed underneath the site's own input.
				clearMouseAim(state);
				if (yieldingToSite()) clearInputs(state);
				if (config.enabled) syncInputs(config, state, performance.now());
			}
			updateNavGuard();
			publishStatus();
		},
		getUnlockCombo: effectiveUnlockCombo,
		onEscapeWhileLocked: () => {
			if (!pointerLock.ownsLock()) return false;
			if (isBareEscapeCombo(effectiveUnlockCombo()) && pointerLock.isFullscreen()) {
				return 'defer-keyup';
			}
			pointerLock.exitOwnLock();
			return 'released';
		},
		onEscapeKeyUp: () => {
			if (escapeReleaseTimer !== null) clearTimeout(escapeReleaseTimer);
			// Defer one macrotask so browser kKeyUp finishes while Escape is still locked.
			escapeReleaseTimer = setTimeout(() => {
				escapeReleaseTimer = null;
				if (!tornDown) pointerLock.exitOwnLock();
			}, 0);
		},
	});

	// --- Teardown --------------------------------------------------------------------
	function teardown(): void {
		if (tornDown) return;
		// Release everything while the runtime can still dispatch a truthful disconnect.
		runtime.transition({ ...config, enabled: false });
		tornDown = true;
		if (rafHandle !== null) cancelAnimationFrame(rafHandle);
		rafHandle = null;
		if (escapeReleaseTimer !== null) clearTimeout(escapeReleaseTimer);
		escapeReleaseTimer = null;
		for (const timer of navFallbackReleaseTimers.values()) clearTimeout(timer);
		navFallbackReleaseTimers.clear();
		for (const timer of readyTimers) clearTimeout(timer);
		uninstallCapture();
		navGuard.uninstall();
		pointerLock.cancelPending();
		pointerLock.exitOwnLock();
		window.removeEventListener('gamepadconnected', onGamepadConnected, true);
		window.removeEventListener('gamepaddisconnected', onGamepadDisconnected, true);
		document.removeEventListener('visibilitychange', onVisible, true);
		document.removeEventListener('fullscreenchange', onFullscreenChange, true);
		document.removeEventListener('webkitfullscreenchange', onFullscreenChange, true);
		window.removeEventListener('message', onMessage);
		restoreNavigator();
		delete window.__padmonkInstalled;
	}

	// --- Handshake -------------------------------------------------------------------
	// CRXJS loads this world via dynamic import, so either world may start first.
	// Announce readiness until the first config arrives; the bridge replies on demand.
	function announce(): void {
		if (!gotConfig && !tornDown) post({ kind: 'ready', channel });
	}
	announce();
	readyTimers = [50, 150, 400, 900, 2000].map((ms) => setTimeout(announce, ms));
	publishStatus(true);
}
