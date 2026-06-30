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
} from '../core/gamepad-api';
import {
	clearInputs,
	resetGamepadState,
	snapshot,
	createGamepadState,
} from '../core/gamepad-state';
import { step } from '../core/mapper';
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
import { installNavGuard, shouldArmNavGuard } from './nav-guard';
import { isActiveGamePath } from './page-match';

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
	// 2. State + config (defaults until the bridge posts) + asset URLs.
	const state = createGamepadState();
	let config: Config = normalizeConfig(undefined);
	let iconUrl = '';
	let bindIconBase = '';
	let controllerUrl = '';
	let fontUrl = '';
	let overlayOpen = false;

	// Phase 2 payload threading: data the Phase-3 overlay will render (dropselect,
	// save-as-default, toast). Defaulted so Phase-1 mounting still type-checks.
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
	const override = createGetGamepadsOverride({
		native: nativeGetGamepads,
		state,
		isEnabled: () => config.enabled,
	});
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

	// 4. Per-frame mapper tick. Step every frame so right-stick smoothing decays
	//    to center even with no input (legacy ran the tick continuously).
	function loop(): void {
		step(config, state, performance.now());
		requestAnimationFrame(loop);
	}
	requestAnimationFrame(loop);

	// 5. Shadow UI (HUD dock + binds overlay). Remount only to pick up a font URL
	//    that arrives after the initial mount (props otherwise update reactively).
	let hud: MountHandle<HudProps> | null = null;
	let overlay: MountHandle<OverlayProps> | null = null;
	let toastUi: MountHandle<ToastProps> | null = null;
	let mountedFontUrl = '';

	// Active game session: legacy xbox.com uses /<locale>/play/launch/...;
	// the new play.xbox.com experience uses /stream/<product-id>/<slug>.
	// Used to fade the HUD only during play, not on dashboards or test sites.
	const isInGame = (): boolean => isActiveGamePath(location.pathname);

	const hudProps = (): HudProps => ({
		iconUrl,
		locale: config.locale,
		toggleCombo: config.toggleCombo,
		helpCombo: config.helpCombo,
		enabled: config.enabled,
		inGame: isInGame(),
		bindsComplete: allBindsConfigured(config.bindings),
	});
	const overlayProps = (): OverlayProps => ({
		open: overlayOpen,
		locale: config.locale,
		bindings: config.bindings,
		bindIconBase,
		controllerUrl,
		iconUrl,
		enabled: config.enabled,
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

	function mountUi(freshToast = false): void {
		hud = mountHud({ ...hudProps(), fontUrl });
		overlay = mountOverlay({ ...overlayProps(), fontUrl });
		// On a font-remount, the freshly-mounted Toast would otherwise see the still
		// non-null module `toast` and replay it. Seed it null so a stale toast does
		// not re-flash; the next real toast message updates it normally.
		toastUi = mountToast(
			freshToast ? { toast: null, locale: config.locale, fontUrl } : { ...toastProps(), fontUrl },
		);
		mountedFontUrl = fontUrl;
	}
	function refreshUi(): void {
		if (!hud || !overlay || !toastUi) return;
		// @font-face is baked into the shadow <style> at mount; remount once if the
		// bridge delivers a real fontUrl after we mounted with an empty one.
		if (fontUrl && fontUrl !== mountedFontUrl) {
			hud.destroy();
			overlay.destroy();
			toastUi.destroy();
			mountUi(true);
			return;
		}
		hud.update(hudProps());
		overlay.update(overlayProps());
		toastUi.update(toastProps());
		updateNavGuard(); // re-evaluate arming on every config / enabled / overlay change
	}

	if (document.body) mountUi();
	else document.addEventListener('DOMContentLoaded', () => mountUi(), { once: true });

	// Fade the HUD only on an active game session. Xbox routes client-side, so poll
	// the URL and refresh when we enter/leave /play/launch/... or /stream/...
	// (a full reload isn't guaranteed). 1s latency is plenty for a passive opacity change.
	let lastHref = location.href;
	setInterval(() => {
		if (location.href === lastHref) return;
		lastHref = location.href;
		refreshUi();
	}, 1000);

	// 6. Lifecycle helpers.
	function fireConnect(): void {
		if (state.connected) return;
		state.connected = true;
		state.timestamp = performance.now();
		window.dispatchEvent(makeGamepadConnectedEvent(snapshot(state, 0)));
		refreshUi();
	}
	function fireDisconnect(): void {
		if (!state.connected) return;
		const gp = snapshot(state, 0);
		state.connected = false;
		window.dispatchEvent(makeGamepadDisconnectedEvent(gp));
		refreshUi();
	}
	function apply(id: string, down: boolean): void {
		if (!config.bindings[id]) return;
		if (down) state.held.add(id);
		else state.held.delete(id);
		// Reflect edge-triggered inputs immediately, not only on the next RAF. xCloud
		// can poll getGamepads around UI select handling; native pads expose the new
		// button state immediately, so keep the virtual snapshot in lockstep.
		step(config, state, performance.now());
		if (down) fireConnect(); // first mapped down brings the pad online
	}

	// --- Nav guard (mouse back/forward neutralizer) ----------------------------
	// Mouse buttons 3/4 trigger non-cancelable browser back/forward (see
	// nav-guard.ts). We arm a history-sentinel guard only during pointer-locked
	// gameplay with a nav button bound, and pulse the bound action when our
	// sentinel is popped (the raw mousedown for those buttons isn't reliable).
	let pointerLocked = false;
	const NAV_BUTTON_IDS = ['Mouse3', 'Mouse4'] as const;
	function pulseNavButtons(): void {
		for (const id of NAV_BUTTON_IDS) {
			if (!config.bindings[id]) continue;
			apply(id, true);
			setTimeout(() => apply(id, false), 60); // brief pulse, mirrors the wheel path
		}
	}
	const navGuard = installNavGuard({ onNavInput: pulseNavButtons });
	function updateNavGuard(): void {
		const navButtonBound = NAV_BUTTON_IDS.some((id) => Boolean(config.bindings[id]));
		if (shouldArmNavGuard({ enabled: config.enabled, navButtonBound, pointerLocked })) {
			navGuard.arm();
		} else {
			navGuard.disarm();
		}
	}
	function toggle(): void {
		config.enabled = !config.enabled;
		if (config.enabled) {
			resetGamepadState(state); // clear stale deflection before re-enable
		} else {
			clearInputs(state);
			fireDisconnect();
			if (document.pointerLockElement) {
				try {
					document.exitPointerLock();
				} catch {
					/* ignore */
				}
			}
		}
		refreshUi();
		persistEnabled();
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
			try {
				document.exitPointerLock?.();
			} catch {
				/* ignore */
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
	function closeOverlay(): void {
		setOverlay(false);
	}
	function persistEnabled(): void {
		window.postMessage({ __padmonk: 'set-enabled', enabled: config.enabled }, '*');
	}
	// Open the advanced settings page (relayed isolated-world → service worker).
	function openOptions(): void {
		window.postMessage({ __padmonk: 'open-options' }, '*');
	}
	// Phase 2 overlay seams → bridge (session-local switch + durable save-as-default).
	function onSelectProfile(id: string): void {
		window.postMessage({ __padmonk: 'set-active-profile', profileId: id }, '*');
	}
	function onSaveAsDefault(): void {
		window.postMessage({ __padmonk: 'save-as-default' }, '*');
	}

	// 7. Config bridge (isolated world → MAIN). Asset URLs arrive ONLY here.
	//    HANDSHAKE: the bridge may post before this listener exists (CRXJS loads
	//    us via async dynamic import). So we PING the bridge with `hello` and keep
	//    retrying until the first config arrives; the bridge replies on demand.
	let gotConfig = false;
	window.addEventListener('message', (e) => {
		if (e.source !== window) return;
		const d = e.data as { __padmonk?: string; config?: unknown } & Record<string, unknown>;
		if (!d) return;
		if (d.__padmonk === 'toast') {
			// Auto-load toast: bump the id so an identical profile/game retriggers it.
			const profileName = typeof d.profileName === 'string' ? d.profileName : '';
			const toastGame = typeof d.gameName === 'string' ? d.gameName : '';
			toast = { id: ++toastSeq, profileName, gameName: toastGame };
			toastUi?.update({ toast, locale: config.locale });
			return;
		}
		if (d.__padmonk !== 'config') return;
		gotConfig = true;
		if (typeof d.iconUrl === 'string' && d.iconUrl) iconUrl = d.iconUrl;
		if (typeof d.bindIconBase === 'string' && d.bindIconBase) bindIconBase = d.bindIconBase;
		if (typeof d.controllerUrl === 'string' && d.controllerUrl) controllerUrl = d.controllerUrl;
		if (typeof d.fontUrl === 'string' && d.fontUrl) fontUrl = d.fontUrl;
		// Phase 2 fields (productId/slug/gameName are legitimately null off a game).
		if (Array.isArray(d.profiles)) {
			profiles = d.profiles as { id: string; name: string }[];
		}
		if (typeof d.activeProfileId === 'string') activeProfileId = d.activeProfileId;
		gameName = typeof d.gameName === 'string' ? d.gameName : null;
		gameImageUrl = typeof d.gameImageUrl === 'string' ? d.gameImageUrl : '';
		if (typeof d.contextDefaultProfileId === 'string') {
			contextDefaultProfileId = d.contextDefaultProfileId;
		}
		contextScope = d.contextScope === 'game' ? 'game' : 'global';
		config = normalizeConfig(d.config);
		refreshUi();
	});
	function requestConfig(): void {
		if (gotConfig) return;
		window.postMessage({ __padmonk: 'hello' }, '*');
	}
	requestConfig();
	for (const t of [50, 150, 400, 900]) setTimeout(requestConfig, t);

	// 8. Wire DOM capture via a small typed controller seam.
	const ctrl: CaptureController = {
		getConfig: () => config,
		isBound: (id) => Boolean(config.bindings[id]),
		apply,
		onToggleCombo: toggle,
		onHelpCombo,
		onEscape: closeOverlay,
		isUiEvent: isPadm0nkUiEvent,
		requestPointerLockIfEnabled: () => {
			if (!config.lockPointerOnClick) return;
			// Bug 3: never (re)lock while the binds modal is open — a click inside the
			// modal must keep the cursor free so the user can dismiss it.
			if (overlayOpen) return;
			try {
				document.documentElement.requestPointerLock?.();
			} catch {
				/* ignore */
			}
		},
		addMouseDelta: (dx, dy) => {
			state.mouseDX += dx;
			state.mouseDY += dy;
		},
		clearInputs: () => clearInputs(state),
		onPointerLockChange: (locked) => {
			pointerLocked = locked;
			updateNavGuard();
		},
	};
	installInputCapture(ctrl);
}
