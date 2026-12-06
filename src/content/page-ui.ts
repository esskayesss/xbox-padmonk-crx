// In-page Shadow DOM UI (HUD dock, binds overlay, auto-load toast), owned by
// the ISOLATED bridge in the top frame only. Asset URLs come straight from
// chrome.runtime.getURL; nothing here is reachable from page script.

import type { AimSettingKey } from '../core/aim-settings';
import { allBindsConfigured } from '../core/controller-actions';
import { resolveUnlockCombo } from '../core/fields';
import type { Locale } from '../core/i18n';
import { supportsRightControlUnlock } from '../shared/keyboard-layout';
import type { Config } from '../core/types';
import {
	mountHud,
	mountOverlay,
	mountToast,
	type HudProps,
	type MountHandle,
	type OverlayProps,
	type ToastProps,
} from '../ui/shadow';
import type { MainStatus } from './bridge-protocol';

export interface PageUiView {
	config: Config;
	status: MainStatus | null;
	overlayOpen: boolean;
	inGame: boolean;
	layoutMap?: ReadonlyMap<string, string>;
	profiles: { id: string; name: string }[];
	activeProfileId: string;
	gameName: string | null;
	gameImageUrl: string;
	contextDefaultProfileId: string;
	contextScope: 'game' | 'global';
	toast: ToastProps['toast'];
}

export interface PageUiActions {
	onCloseOverlay(): void;
	onEnableAnyway(): void;
	onConfigure(): void;
	onSelectProfile(profileId: string): void;
	onSaveAsDefault(): void;
	onAimSlider(key: AimSettingKey, raw: string, terminal: boolean): void;
	onAimNumber(key: AimSettingKey, raw: string): void;
	onAimToggle(key: 'invertY' | 'rawMouseInput', value: boolean): void;
}

export interface PageUi {
	update(view: PageUiView): void;
	/** Close a nested overlay popup (profile dropdown); true when one was open. */
	dismissNested(): boolean;
	destroy(): void;
}

function assetUrl(path: string): string {
	try {
		return chrome.runtime?.getURL?.(path) ?? '';
	} catch {
		return '';
	}
}

/** Lock page scroll behind the open overlay, restoring prior inline overflow. */
function createScrollLock(): (on: boolean) => void {
	let locked = false;
	let html = '';
	let body = '';
	return (on) => {
		if (on === locked) return;
		locked = on;
		const root = document.documentElement;
		if (on) {
			html = root.style.overflow;
			body = document.body?.style.overflow ?? '';
			root.style.overflow = 'hidden';
			if (document.body) document.body.style.overflow = 'hidden';
		} else {
			root.style.overflow = html;
			if (document.body) document.body.style.overflow = body;
		}
	};
}

/** Mount once the body exists; updates before mount are kept and replayed. */
export function createPageUi(actions: PageUiActions): PageUi {
	const platformHasRightCtrl = supportsRightControlUnlock();
	const iconUrl = assetUrl('icons/padmonk.png');
	const controllerUrl = assetUrl('assets/xbox-controller.svg');
	const bindIconBase = assetUrl('assets/bind-icons/');
	const lockScroll = createScrollLock();
	let hud: MountHandle<HudProps> | null = null;
	let overlay: MountHandle<OverlayProps> | null = null;
	let toast: MountHandle<ToastProps> | null = null;
	let latest: PageUiView | null = null;
	let destroyed = false;
	let dismissNested: (() => boolean) | null = null;
	const onRegisterDismiss = (dismiss: (() => boolean) | null): void => {
		dismissNested = dismiss;
	};

	const locale = (view: PageUiView): Locale => view.config.locale;
	const enabled = (view: PageUiView): boolean =>
		view.status?.effectiveEnabled ?? view.config.enabled;

	function hudProps(view: PageUiView): HudProps {
		return {
			iconUrl,
			locale: locale(view),
			showHud: view.config.showHud,
			layoutMap: view.layoutMap,
			toggleCombo: view.config.toggleCombo,
			helpCombo: view.config.helpCombo,
			enabled: enabled(view),
			nativeSuppressed: view.status?.nativeSuppressed ?? false,
			inGame: view.inGame,
			bindsComplete: allBindsConfigured(view.config.bindings),
			mouseLStickConfigured: Boolean(view.config.mouseLStickInput),
			mouseLStickActive: view.status?.mouseLStickActive ?? false,
			mouseLStickIconUrl: bindIconBase ? `${bindIconBase}left-stick.svg` : '',
			unlockCombo: resolveUnlockCombo(
				view.config.unlockCombo,
				platformHasRightCtrl &&
					!view.config.bindings.ControlRight &&
					view.config.mouseLStickInput !== 'ControlRight',
			),
			pointerLocked: Boolean(view.status?.pointerLocked && !view.status?.yieldingToSite),
			lockPointerOnClick: view.config.lockPointerOnClick,
		};
	}

	function overlayProps(view: PageUiView): OverlayProps {
		return {
			open: view.overlayOpen,
			locale: locale(view),
			layoutMap: view.layoutMap,
			bindings: view.config.bindings,
			mouseLStickInput: view.config.mouseLStickInput,
			bindIconBase,
			controllerUrl,
			iconUrl,
			enabled: enabled(view),
			nativeSuppressed: view.status?.nativeSuppressed ?? false,
			onEnableAnyway: actions.onEnableAnyway,
			onClose: actions.onCloseOverlay,
			onConfigure: actions.onConfigure,
			profiles: view.profiles,
			activeProfileId: view.activeProfileId,
			gameName: view.gameName,
			gameImageUrl: view.gameImageUrl,
			contextDefaultProfileId: view.contextDefaultProfileId,
			contextScope: view.contextScope,
			onSelectProfile: actions.onSelectProfile,
			onSaveAsDefault: actions.onSaveAsDefault,
			onRegisterDismiss,
			aim: {
				sensitivity: view.config.sensitivity,
				verticalScale: view.config.verticalScale,
				smoothing: view.config.smoothing,
				aimMin: view.config.aimMin,
				aimCurve: view.config.aimCurve,
			},
			invertY: view.config.invertY,
			rawMouseInput: view.config.rawMouseInput,
			onAimSlider: actions.onAimSlider,
			onAimNumber: actions.onAimNumber,
			onAimToggle: actions.onAimToggle,
		};
	}

	function mount(): void {
		if (destroyed || hud || !latest) return;
		hud = mountHud(hudProps(latest));
		overlay = mountOverlay(overlayProps(latest));
		toast = mountToast({ toast: latest.toast, locale: locale(latest) });
	}

	const onReady = (): void => mount();
	if (!document.body) document.addEventListener('DOMContentLoaded', onReady, { once: true });

	return {
		update(view) {
			if (destroyed) return;
			latest = view;
			lockScroll(view.overlayOpen);
			if (!hud) {
				if (document.body) mount();
				return;
			}
			hud.update(hudProps(view));
			overlay?.update(overlayProps(view));
			toast?.update({ toast: view.toast, locale: locale(view) });
		},
		dismissNested() {
			return dismissNested?.() ?? false;
		},
		destroy() {
			if (destroyed) return;
			destroyed = true;
			document.removeEventListener('DOMContentLoaded', onReady);
			lockScroll(false);
			hud?.destroy();
			overlay?.destroy();
			toast?.destroy();
			hud = overlay = toast = null;
		},
	};
}
