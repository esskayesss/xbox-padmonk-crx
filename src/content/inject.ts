// padmonk inject.ts — MAIN-world THIN coordinator (runs at document_start).
//
// Wires the pure core modules + injected shadow UI into the live page:
//   - patches navigator.getGamepads so the page sees our virtual Xbox pad,
//   - runs a per-frame mapper tick over keyboard/mouse state,
//   - mounts the HUD + binds overlay in shadow DOM,
//   - receives config + asset URLs from the isolated-world bridge,
//   - owns lifecycle (connect/disconnect/toggle) and feeds input-capture a
//     small typed controller. All DOM event wiring lives in input-capture.ts.

import { normalizeConfig } from '../core/config';
import {
	makeGamepadConnectedEvent,
	makeGamepadDisconnectedEvent,
	createGetGamepadsOverride,
	findFreeGamepadIndex,
} from '../core/gamepad-api';
import { clearInputs, clearMouseAim, snapshot, createGamepadState } from '../core/gamepad-state';
import { isMouseLStickActive, step, syncInputs } from '../core/mapper';
import { allBindsConfigured } from '../core/controller-actions';
import type { Config } from '../core/types';
import {
	mountHud,
	mountOverlay,
	mountToast,
	isPadm0nkUiEvent,
	type HudProps,
	type OverlayProps,
	type ToastProps,
	type MountHandle,
} from '../ui/shadow';
import { installInputCapture, type CaptureController } from './input-capture';
import {
	createRuntimeTransitionController,
	type RuntimeTransitionController,
} from './runtime-transition';
import {
	hasNavMouseInput,
	installNavGuard,
	isNavMouseInputActive,
	shouldArmNavGuard,
} from './nav-guard';
import { createGamepadEventCoordinator } from './gamepad-event-coordinator';
import {
	createNativeRuntimeCoordinator,
	type NativeRuntimeCoordinator,
} from './native-runtime-coordinator';
import { createPointerLockCoordinator } from './pointer-lock';
import {
	hasBlockingPageDialog,
	isEditableEventTarget,
	isInteractiveClickTarget,
} from './surface-gate';
import { isActiveGamePath } from './page-match';
import {
	DIAGNOSTICS_SNAPSHOT,
	GET_DIAGNOSTICS,
	type MainDiagnosticsSnapshot,
} from '../shared/diagnostics';
import { subscribeKeyboardLayout } from '../shared/keyboard-layout';

declare global {
	interface Window {
		__padmonkInstalled?: boolean;
	}
}

// 1. Install guard — never double-install in one world.
if (!window.__padmonkInstalled) {
	window.__padmonkInstalled = true;
	main();
}

function main(): void {
	// 2. State + config (start inert/disabled until the bridge posts hydrated
	//    storage authority) + asset URLs.
	const state = createGamepadState();
	const initialDurableConfig: Config = { ...normalizeConfig(undefined), enabled: false };
	// Every runtime-facing consumer reads effective config. Durable intent stays
	// in nativeRuntime so native-pad suppression never writes globals.enabled.
	let config: Config = { ...initialDurableConfig };
	let iconUrl = '';
	let bindIconBase = '';
	let controllerUrl = '';
	let overlayOpen = false;
	let gotConfig = false;
	let layoutMap: ReadonlyMap<string, string> | undefined = undefined;

	// Overlay profile context. Defaults keep off-game documents valid.
	let profiles: { id: string; name: string }[] = [];
	let activeProfileId = '';
	let gameName: string | null = null;
	let gameImageUrl = '';
	let contextDefaultProfileId = '';
	let contextScope: 'game' | 'global' = 'global';

	// Auto-load toast state. `id` bumps on every new toast so re-showing the same
	// profile/game retriggers the Toast component's dismiss timer.
	let toast: { id: number; profileName: string; gameName: string } | null = null;
	let toastSeq = 0;

	// 3. Patch the Gamepad API. Capture native first, then install the override
	//    (also as webkitGetGamepads for engines that reference it). Legacy parity.
	const nativeGetGamepads = navigator.getGamepads?.bind(navigator) ?? null;
	// Assigned before page can observe input/lifecycle events. No mutable ref box:
	// runtime owns reservations and transitions directly.
	let runtime: RuntimeTransitionController;
	let nativeRuntime: NativeRuntimeCoordinator;
	const override = createGetGamepadsOverride({ native: nativeGetGamepads, state });
	// 4. Per-frame mapper tick. Step every frame so right-stick smoothing decays
	//    to center even with no input (legacy ran the tick continuously).
	function loop(): void {
		// Poll captured native state too: browsers may miss lifecycle events while a
		// document is backgrounded, but the next runtime frame still reconciles.
		gamepadEvents.reconcileNativeGamepads(nativeGetGamepads ? nativeGetGamepads() : []);
		step(config, state, performance.now());
		// Getter stays observational. Runtime owns collision sampling + relocation.
		runtime.monitorNativeGamepads();
		requestAnimationFrame(loop);
	}

	// 5. Shadow UI (HUD dock + binds overlay). Font contract is self-contained in
	//    shadow.ts, so bridge payloads update only reactive UI state.
	let hud: MountHandle<HudProps> | null = null;
	let overlay: MountHandle<OverlayProps> | null = null;
	let toastUi: MountHandle<ToastProps> | null = null;

	// Active game session: legacy xbox.com uses /<locale>/play/launch/...;
	// the new play.xbox.com experience uses /stream/<product-id>/<slug>.
	// Used to fade the HUD only during play, not on dashboards or test sites.
	const isInGame = (): boolean => isActiveGamePath(location.pathname);

	const hudProps = (): HudProps => ({
		iconUrl,
		locale: config.locale,
		showHud: config.showHud,
		layoutMap,
		toggleCombo: config.toggleCombo,
		helpCombo: config.helpCombo,
		enabled: config.enabled,
		nativeSuppressed: nativeRuntime.status().autoSuppressed,
		inGame: isInGame(),
		bindsComplete: allBindsConfigured(config.bindings),
		mouseLStickConfigured: Boolean(config.mouseLStickInput),
		mouseLStickActive: isMouseLStickActive(config, state),
		mouseLStickIconUrl: bindIconBase ? `${bindIconBase}left-stick.svg` : '',
	});
	const overlayProps = (): OverlayProps => ({
		open: overlayOpen,
		locale: config.locale,
		layoutMap,
		bindings: config.bindings,
		bindIconBase,
		controllerUrl,
		iconUrl,
		enabled: config.enabled,
		nativeSuppressed: nativeRuntime.status().autoSuppressed,
		onEnableAnyway: enableAnyway,
		onClose: closeOverlay,
		onConfigure: openOptions,
		profiles,
		activeProfileId,
		gameName,
		gameImageUrl,
		contextDefaultProfileId,
		contextScope,
		onSelectProfile,
		onSaveAsDefault,
	});

	const toastProps = (): ToastProps => ({
		toast,
		locale: config.locale,
	});

	let isTopFrame = false;
	try {
		isTopFrame = window === window.top;
	} catch {
		isTopFrame = false;
	}

	function mountUi(): void {
		if (!isTopFrame) return;
		hud = mountHud(hudProps());
		overlay = mountOverlay(overlayProps());
		toastUi = mountToast(toastProps());
	}
	function refreshUi(): void {
		if (!hud || !overlay || !toastUi) return;
		hud.update(hudProps());
		overlay.update(overlayProps());
		toastUi.update(toastProps());
	}

	// Fade the HUD only on an active game session. Xbox routes client-side, so poll
	// the URL and refresh when we enter/leave /play/launch/... or /stream/...
	// (a full reload isn't guaranteed). 1s latency is plenty for a passive opacity change.
	if (isTopFrame) {
		subscribeKeyboardLayout((map) => {
			layoutMap = map;
			refreshUi();
		});
		let lastHref = location.href;
		setInterval(() => {
			if (location.href === lastHref) return;
			lastHref = location.href;
			refreshUi();
		}, 1000);
	}

	// 6. Lifecycle helpers. Runtime transition controller owns every config origin
	// and input edge, keeping snapshots/events/config transitions coherent.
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
		refreshUi();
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

	// --- Nav guard (mouse back/forward neutralizer) ----------------------------
	// Mouse buttons 3/4 trigger non-cancelable browser back/forward (see
	// nav-guard.ts). Arm during pointer-locked gameplay when Mouse3/4 is a
	// controller bind OR mouse→LStick activation. Authoritative pulse routes
	// through apply() so Hold/Toggle activation works without browser navigation.
	let pointerLocked = false;
	let navFallbackReleaseTimer: ReturnType<typeof setTimeout> | undefined;
	const pointerLock = createPointerLockCoordinator({
		canRequestLock: () =>
			config.enabled &&
			config.lockPointerOnClick &&
			!overlayOpen &&
			!hasBlockingPageDialog(document),
	});
	function pulseNavButtonFallback(): void {
		// A trusted raw edge is authoritative. The history sentinel is fallback only;
		// dedupe it so Toggle cannot flip twice. The sentinel protects browser Back,
		// therefore its unambiguous fallback input is Mouse3—not every nav binding.
		if (performance.now() - lastRawNavDownAt < 250) return;
		const id = 'Mouse3';
		if (!isNavMouseInputActive(id, config.bindings, config.mouseLStickInput)) return;
		if (navFallbackReleaseTimer !== undefined) clearTimeout(navFallbackReleaseTimer);
		apply(id, true, 'nav-fallback');
		navFallbackReleaseTimer = setTimeout(
			() => {
				navFallbackReleaseTimer = undefined;
				apply(id, false, 'nav-fallback');
			},
			config.mouseLStickMode === 'hold' ? 250 : 60,
		);
	}
	const navGuard = installNavGuard({ onNavInput: pulseNavButtonFallback });
	function updateNavGuard(): void {
		const navButtonBound = hasNavMouseInput(config.bindings, config.mouseLStickInput);
		if (shouldArmNavGuard({ enabled: config.enabled, navButtonBound, pointerLocked })) {
			navGuard.arm();
		} else {
			navGuard.disarm();
		}
	}
	runtime = createRuntimeTransitionController({
		state,
		getConfig: () => config,
		setConfig: (next) => {
			const previous = config;
			// Toggle latch is profile/bind-scoped: clear when activation bind is
			// removed/changed or mode flips. Profile switch arrives with a new config.
			if (
				previous.mouseLStickInput !== next.mouseLStickInput ||
				previous.mouseLStickMode !== next.mouseLStickMode ||
				!next.mouseLStickInput
			) {
				resetMouseLStickLatch();
			}
			config = next;
		},
		now: () => performance.now(),
		reserveIndex: () =>
			findFreeGamepadIndex(nativeGetGamepads ? Array.from(nativeGetGamepads()) : []),
		isReservedIndexOccupied: () => {
			if (state.virtualIndex === null || !nativeGetGamepads) return false;
			const nativePad = nativeGetGamepads()[state.virtualIndex];
			return nativePad !== null && nativePad !== undefined;
		},
		onConnect: (index) => {
			window.dispatchEvent(makeGamepadConnectedEvent(snapshot(state, index)));
			refreshUi();
		},
		onDisconnect: (index) => {
			window.dispatchEvent(makeGamepadDisconnectedEvent(snapshot(state, index)));
			refreshUi();
		},
		exitPointerLock: () => pointerLock.exitOwnLock(),
		reconcileNavGuard: updateNavGuard,
	});
	// Per-document coordinator owns durable/effective projection, native epoch
	// consent, and polling/event synchronization. Captured native getter bypasses
	// our override, so synthetic padmonk snapshots can never begin an epoch.
	nativeRuntime = createNativeRuntimeCoordinator({
		initialDurableConfig,
		initialNativeGamepads: nativeGetGamepads ? nativeGetGamepads() : [],
		transition: (next) => {
			runtime.transition(next);
			refreshUi();
		},
		onNativeConnected: (gamepad) => runtime.handleNativeGamepadConnected(gamepad.index),
		persistEnabled,
	});

	// Window capture handles collision first, then starts suppression. This keeps
	// runtime's disconnect-before-page-listener ordering intact; its deferred
	// reconnect observes coordinator's effective enabled=false and becomes a no-op.
	const gamepadEvents = createGamepadEventCoordinator({
		onNativeConnected: (gamepad) => nativeRuntime.nativeConnected(gamepad),
		onNativeDisconnected: (gamepad) => nativeRuntime.nativeDisconnected(gamepad),
		onNativeReconciled: (gamepads) => nativeRuntime.reconcileNativeGamepads(gamepads),
	});
	window.addEventListener(
		'gamepadconnected',
		(event) => gamepadEvents.handleNativeConnected(event as GamepadEvent),
		true,
	);
	window.addEventListener(
		'gamepaddisconnected',
		(event) => gamepadEvents.handleNativeDisconnected(event as GamepadEvent),
		true,
	);
	if (isTopFrame) {
		if (document.body) mountUi();
		else document.addEventListener('DOMContentLoaded', () => mountUi(), { once: true });
	}
	requestAnimationFrame(loop);

	// Listener exists before replacement; page sees a native collision only after
	// runtime can relocate virtual pad through controlled lifecycle callbacks.
	try {
		Object.defineProperty(navigator, 'getGamepads', {
			configurable: true,
			enumerable: true,
			value: override,
		});
		Object.defineProperty(navigator, 'webkitGetGamepads', {
			configurable: true,
			enumerable: true,
			value: override,
		});
	} catch {
		/* page refused getGamepads override */
	}

	function enableAnyway(): void {
		nativeRuntime.enableAnyway();
	}
	function toggle(): void {
		if (!gotConfig) return;
		nativeRuntime.toggle();
	}
	// Scroll-lock the page while the overlay is open (Bug: page scrolled behind
	// the modal). Saves + restores the prior inline overflow on <html> and <body>.
	let scrollLocked = false;
	let prevHtmlOverflow = '';
	let prevBodyOverflow = '';
	function lockScroll(on: boolean): void {
		if (on === scrollLocked) return;
		scrollLocked = on;
		const html = document.documentElement;
		const body = document.body;
		if (on) {
			prevHtmlOverflow = html.style.overflow;
			prevBodyOverflow = body?.style.overflow ?? '';
			html.style.overflow = 'hidden';
			if (body) body.style.overflow = 'hidden';
		} else {
			html.style.overflow = prevHtmlOverflow;
			if (body) body.style.overflow = prevBodyOverflow;
		}
	}

	// Single source of truth for overlay open/close. Opening frees the cursor
	// (exit pointer lock so the modal is clickable — locked-pointer mouse events
	// retarget to <html>, which would make the close button unreachable) and
	// locks page scroll; closing restores both.
	function setOverlay(open: boolean): void {
		if (overlayOpen === open) return;
		overlayOpen = open;
		if (open) {
			pointerLock.cancelPending();
			if (document.pointerLockElement) {
				try {
					document.exitPointerLock?.();
				} catch {
					/* ignore */
				}
			}
			lockScroll(true);
		} else {
			lockScroll(false);
		}
		refreshUi();
	}
	function onHelpCombo(): void {
		setOverlay(!overlayOpen);
	}
	function closeOverlay(): boolean {
		if (!overlayOpen) return false;
		setOverlay(false);
		return true;
	}
	// NativeRuntimeCoordinator is sole toggle authority. It calls this only for
	// explicit durable intent changes; native-epoch-only Enable Anyway stays local.
	function persistEnabled(enabled: boolean): void {
		window.postMessage({ __padmonk: 'set-enabled', enabled }, '*');
	}
	function openOptions(): void {
		window.postMessage({ __padmonk: 'open-options' }, '*');
	}
	function onSelectProfile(profileId: string): void {
		window.postMessage({ __padmonk: 'set-active-profile', profileId }, '*');
	}
	function onSaveAsDefault(): void {
		window.postMessage({ __padmonk: 'save-as-default' }, '*');
	}

	// 7. Config bridge (isolated world → MAIN). Asset URLs arrive ONLY here.
	//    HANDSHAKE: the bridge may post before this listener exists (CRXJS loads
	//    us via async dynamic import). So we PING the bridge with `hello` and keep
	//    retrying until the first config arrives; the bridge replies on demand.
	// Every bridge payload updates durable intent only. It never grants this
	// document native-epoch consent, including after an asset-only handshake.
	window.addEventListener('message', (e) => {
		if (e.source !== window) return;
		const d = e.data as { __padmonk?: string; config?: unknown } & Record<string, unknown>;
		if (!d) return;
		if (
			d.__padmonk === GET_DIAGNOSTICS &&
			typeof d.requestId === 'string' &&
			d.requestId.length > 0 &&
			d.requestId.length <= 64
		) {
			const fsEl =
				document.fullscreenElement ??
				(document as Document & { webkitFullscreenElement?: Element | null })
					.webkitFullscreenElement ??
				null;
			const snapshotPayload: MainDiagnosticsSnapshot = {
				virtualPad: {
					connected: state.connected,
					virtualIndex: state.virtualIndex,
				},
				effectiveEnabled: config.enabled,
				nativeSuppressed: nativeRuntime.status().autoSuppressed,
				pointerLock: pointerLock.getDiagnostics(),
				blockingDialogVisible: hasBlockingPageDialog(document),
				fullscreenActive: fsEl !== null,
				overlayOpen,
			};
			window.postMessage(
				{ __padmonk: DIAGNOSTICS_SNAPSHOT, requestId: d.requestId, snapshot: snapshotPayload },
				'*',
			);
			return;
		}
		if (d.__padmonk === 'toast') {
			// Auto-load toast: bump the id so an identical profile/game retriggers it.
			const profileName = typeof d.profileName === 'string' ? d.profileName : '';
			const toastGame = typeof d.gameName === 'string' ? d.gameName : '';
			toast = { id: ++toastSeq, profileName, gameName: toastGame };
			toastUi?.update({ toast, locale: config.locale });
			return;
		}
		if (d.__padmonk === 'assets') {
			if (typeof d.iconUrl === 'string' && d.iconUrl) iconUrl = d.iconUrl;
			if (typeof d.bindIconBase === 'string' && d.bindIconBase) bindIconBase = d.bindIconBase;
			if (typeof d.controllerUrl === 'string' && d.controllerUrl) controllerUrl = d.controllerUrl;
			refreshUi();
			return;
		}
		if (d.__padmonk !== 'config') return;
		gotConfig = true;
		if (typeof d.iconUrl === 'string' && d.iconUrl) iconUrl = d.iconUrl;
		if (typeof d.bindIconBase === 'string' && d.bindIconBase) bindIconBase = d.bindIconBase;
		if (typeof d.controllerUrl === 'string' && d.controllerUrl) controllerUrl = d.controllerUrl;
		// Profile context fields are legitimately null off a game.
		if (Array.isArray(d.profiles)) {
			profiles = d.profiles as { id: string; name: string }[];
		}
		const nextActiveProfileId =
			typeof d.activeProfileId === 'string' ? d.activeProfileId : activeProfileId;
		// Profile switch must clear Toggle latch even when activation bind matches.
		if (nextActiveProfileId !== activeProfileId) resetMouseLStickLatch();
		activeProfileId = nextActiveProfileId;
		gameName = typeof d.gameName === 'string' ? d.gameName : null;
		gameImageUrl = typeof d.gameImageUrl === 'string' ? d.gameImageUrl : '';
		if (typeof d.contextDefaultProfileId === 'string') {
			contextDefaultProfileId = d.contextDefaultProfileId;
		}
		contextScope = d.contextScope === 'game' ? 'game' : 'global';
		nativeRuntime.setDurableEnabled(normalizeConfig(d.config));
	});
	function requestConfig(): void {
		if (gotConfig) return;
		window.postMessage({ __padmonk: 'hello' }, '*');
	}
	requestConfig();
	for (const t of [50, 150, 400, 900, 2000]) setTimeout(requestConfig, t);

	// 8. Wire DOM capture via a small typed controller seam.
	const ctrl: CaptureController = {
		getConfig: () => config,
		// Activation is not a controller Action, but still swallows + receives edges.
		isBound: (id) => Boolean(config.bindings[id]) || id === config.mouseLStickInput,
		apply,
		onToggleCombo: toggle,
		onHelpCombo,
		onEscape: closeOverlay,
		isUiEvent: isPadm0nkUiEvent,
		isEditableTarget: (e) => isEditableEventTarget(e, document),
		hasBlockingDialog: () => hasBlockingPageDialog(document),
		isInteractiveClickTarget: (e) => isInteractiveClickTarget(e),
		schedulePointerLock: () => pointerLock.scheduleDeferredLock(),
		cancelPendingPointerLock: () => pointerLock.cancelPending(),
		onPointerLockError: () => pointerLock.handlePointerLockError(),
		addMouseDelta: (dx, dy) => {
			state.mouseDX += dx;
			state.mouseDY += dy;
		},
		clearInputs: () => {
			// Blur/hidden: drop held keys + Hold activation; keep Toggle latch (FRD).
			clearInputs(state);
			if (config.enabled) syncInputs(config, state, performance.now());
			// Immediate HUD refresh so Hold pill goes inactive without waiting for
			// the next activation edge / config message.
			refreshUi();
		},
		onPointerLockChange: (_locked) => {
			const locked = pointerLock.handlePointerLockChange();
			pointerLocked = locked;
			if (!locked) {
				// Lock loss: residual velocity must not coast sticks while unlocked.
				// Toggle latch persists (FRD); Hold physical state is unchanged here.
				clearMouseAim(state);
				if (config.enabled) syncInputs(config, state, performance.now());
			}
			updateNavGuard();
		},
	};
	installInputCapture(ctrl);
}
