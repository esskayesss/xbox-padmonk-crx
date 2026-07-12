// Shadow-DOM mount helpers for the injected UI surfaces (HUD + binds overlay).
//
// =====================================================================
// P6 CONTRACT — read this before wiring the coordinator (content/inject.ts).
// =====================================================================
//
// Public API (signatures P6 calls):
//
//   mountHud(opts: HudMountOptions): MountHandle<HudProps>
//   mountOverlay(opts: OverlayMountOptions): MountHandle<OverlayProps>
//
//   interface MountHandle<P> {
//     host: HTMLElement;          // the shadow HOST div (use in composedPath checks)
//     root: ShadowRoot;           // open shadow root (style + component live here)
//     update(patch: Partial<P>): void;  // push live config/state; reactive
//     destroy(): void;            // unmount component + remove host from DOM
//   }
//
// CLICK-SAFETY (P6 relies on this):
//   - Each host carries a stable attribute: `data-padmonk="hud"` | `"overlay"`.
//     Match it in `event.composedPath()` to SKIP pointer-lock / game-bind on
//     clicks landing on our UI. Helpers exported below:
//       HUD_HOST_SELECTOR, OVERLAY_HOST_SELECTOR, isPadm0nkUiEvent(e)
//   - The host is `position:fixed; inset:0; pointer-events:none` so it never
//     blocks page clicks; only the inner panel(s) set `pointer-events:auto`.
//   - SECOND LINE OF DEFENSE (already handled inside the components): the HUD
//     dock and overlay panel stopPropagation on pointerdown/mousedown/mouseup/
//     click (legacy parity). So even without the composedPath check, a click on
//     the panel will not bubble to the page. P6 should STILL do the composedPath
//     check for capture-phase listeners (which run before the components see the
//     event) and for pointer-lock suppression.
//
// STYLE ISOLATION (REBUILD.md "Style isolation" + Bug 7):
//   - Compiled Tailwind CSS is imported as a string via `?inline` and injected
//     into a `<style>` inside the shadow root — NOT a page-level `<style>`.
//     This isolates from the page and dodges page `style-src` CSP.
//   - Bahnschrift loads directly from Xbox CDN via `@font-face`. Local sources
//     load first; CDN failure degrades to the Segoe UI/system fallback stack.
//
// =====================================================================

import { mount, unmount, type Component } from 'svelte';
import { createPropsBox } from './reactive-props.svelte';
import Hud from './hud/Hud.svelte';
import BindsOverlay from './binds-overlay/BindsOverlay.svelte';
import Toast from './binds-overlay/Toast.svelte';
import type { Bindings, Combo } from '../core/types';
import type { Locale } from '../core/i18n';
// Compiled Tailwind + theme tokens as a string (CSP-safe shadow injection).
import compiledCss from './styles/theme.css?inline';

/** Attribute used to identify our shadow hosts in composedPath. */
export const HOST_ATTR = 'data-padmonk';
export const HUD_HOST_VALUE = 'hud';
export const OVERLAY_HOST_VALUE = 'overlay';
export const TOAST_HOST_VALUE = 'toast';
export const HUD_HOST_SELECTOR = `[${HOST_ATTR}="${HUD_HOST_VALUE}"]`;
export const OVERLAY_HOST_SELECTOR = `[${HOST_ATTR}="${OVERLAY_HOST_VALUE}"]`;

const BAHNSCHRIFT_CDN_URL =
	'https://assets.play.xbox.com/playxbox/static/media/Bahnschrift.30b0e116.woff';

/** Readable when local and CDN font sources are unavailable. */
const FONT_FAMILY = `"Bahnschrift", "Segoe UI", system-ui, sans-serif`;

const BAHNSCHRIFT_FONT_FACE = `@font-face{font-family:"Bahnschrift";font-style:normal;font-weight:600;font-stretch:normal;font-display:swap;src:local("Bahnschrift"),local("Bahnschrift Regular"),url("${BAHNSCHRIFT_CDN_URL}") format("woff");}`;

/** A live handle returned by mountHud / mountOverlay. */
export interface MountHandle<P> {
	/** The shadow HOST element — match this in event.composedPath() (click-safety). */
	host: HTMLElement;
	/** The open shadow root (style + mounted component live here). */
	root: ShadowRoot;
	/** Push a partial props patch; the component updates reactively. */
	update(patch: Partial<P>): void;
	/** Unmount the component and remove the host from the DOM. */
	destroy(): void;
}

export type HudProps = {
	iconUrl: string;
	/** Active UI language. */
	locale: Locale;
	toggleCombo: Combo;
	helpCombo: Combo;
	enabled: boolean;
	/** Durable intent is on, but a real native pad paused virtual output this epoch. */
	nativeSuppressed: boolean;
	/** True on an active game session (/play/launch/... or play.xbox.com /stream/...) — fades the HUD. */
	inGame: boolean;
	/** False when one or more controller actions have no input bound. */
	bindsComplete: boolean;
	/** True when the active profile has a mouse→LStick activation bind. */
	mouseLStickConfigured: boolean;
	/** Hold/Toggle activation latch (pointer-lock still gates stick output). */
	mouseLStickActive: boolean;
	/** Resolved URL for the left-stick bind icon. */
	mouseLStickIconUrl: string;
};

export type OverlayProps = {
	open: boolean;
	/** Active UI language. */
	locale: Locale;
	bindings: Bindings;
	bindIconBase: string;
	/** Recolored Xbox controller art (center pad-map). */
	controllerUrl: string;
	/** Brand icon (overlay header orb). */
	iconUrl: string;
	/** Effective enabled state — drives mapper/input/HUD/overlay behavior. */
	enabled: boolean;
	/** True only while a native-pad epoch auto-pauses virtual output. */
	nativeSuppressed: boolean;
	/** Epoch-only consent action; does not mutate durable globals.enabled. */
	onEnableAnyway: () => void;
	/** Invoked when the user closes via the close button or backdrop click. */
	onClose: () => void;
	/** Opens the extension Options page through the isolated bridge. */
	onConfigure: () => void;
	// Profile selection and default-saving context for BindsOverlay.
	/** All profiles as {id,name} for the overlay dropselect. */
	profiles: { id: string; name: string }[];
	/** The profile id this tab currently resolves to. */
	activeProfileId: string;
	/** The captured human name for the current game, or null. */
	gameName: string | null;
	/** Best-effort poster/box-art URL for the current game, or '' when unknown. */
	gameImageUrl: string;
	/** The current default profile id for THIS context (game default or global). */
	contextDefaultProfileId: string;
	/** Whether a per-game default is in effect ('game') or the global one ('global'). */
	contextScope: 'game' | 'global';
	/** Session-local active-profile selection. */
	onSelectProfile: (profileId: string) => void;
	/** Makes active profile default for current game or global context. */
	onSaveAsDefault: () => void;
};

/** Props for the transient auto-load toast surface. */
export type ToastProps = {
	/** A monotonically-changing toast; null when nothing to show. */
	toast: { id: number; profileName: string; gameName: string } | null;
	/** Active UI language. */
	locale: Locale;
};

export type HudMountOptions = HudProps;
export type OverlayMountOptions = OverlayProps;
export type ToastMountOptions = ToastProps;

/**
 * True when an event originated inside one of our shadow hosts. P6 uses this
 * (via composedPath) to skip pointer-lock / game-bind for HUD/overlay clicks.
 */
export function isPadm0nkUiEvent(e: Event): boolean {
	const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
	for (const node of path) {
		if (
			node instanceof HTMLElement &&
			(node.matches?.(HUD_HOST_SELECTOR) || node.matches?.(OVERLAY_HOST_SELECTOR))
		) {
			return true;
		}
	}
	return false;
}

/** Build the `<style>` text: compiled Tailwind + font contract + base. */
function buildStyleText(): string {
	// Scoped reset + font on the root wrapper. Colors come only from theme tokens.
	// --tw-border-style: Tailwind v4 `border` utilities resolve border-style via
	// this var, whose default comes from an @property rule that does NOT take
	// effect inside a shadow root. Without it, var() is guaranteed-invalid and
	// border-style computes to `none` (visible widths, invisible borders). Seed it
	// as a normal inherited custom property so every descendant utility works.
	const base = `:host{all:initial}.padmonk-ui{font-family:${FONT_FAMILY};--tw-border-style:solid;}`;
	return `${BAHNSCHRIFT_FONT_FACE}\n${compiledCss}\n${base}`;
}

/**
 * Create a fixed, full-viewport, click-through shadow host and inject the
 * compiled CSS (+ font) into its open shadow root. Returns the host, root, and
 * a mount target div (class `padmonk-ui`, where the Svelte component mounts).
 */
function createShadowHost(hostValue: string): {
	host: HTMLElement;
	root: ShadowRoot;
	target: HTMLElement;
} {
	const host = document.createElement('div');
	host.setAttribute(HOST_ATTR, hostValue);
	// Click-through: the host never blocks the page; only inner panels opt in.
	host.style.cssText =
		'position:fixed;inset:0;z-index:2147483647;pointer-events:none;border:0;margin:0;padding:0;';

	const root = host.attachShadow({ mode: 'open' });

	const style = document.createElement('style');
	style.textContent = buildStyleText();
	root.appendChild(style);

	const target = document.createElement('div');
	target.className = 'padmonk-ui';
	root.appendChild(target);

	return { host, root, target };
}

/** Append a host to <body> (or document element if body not ready yet). */
function attachHost(host: HTMLElement): void {
	(document.body ?? document.documentElement).appendChild(host);
}

/**
 * Generic: mount a Svelte component into a fresh shadow host with reactive
 * props. mountHud/mountOverlay are thin typed wrappers over this.
 */
function mountInShadow<P extends Record<string, any>>(
	ComponentCtor: Component<P>,
	hostValue: string,
	initialProps: P,
): MountHandle<P> {
	const { host, root, target } = createShadowHost(hostValue);
	attachHost(host);

	const box = createPropsBox<P>(initialProps);
	const instance = mount(ComponentCtor, { target, props: box.props });

	let destroyed = false;
	let updateQueued = false;
	let pendingPatch: Partial<P> | null = null;

	function flushPendingUpdate(): void {
		updateQueued = false;
		if (destroyed || pendingPatch === null) return;
		const patch = pendingPatch;
		pendingPatch = null;
		box.set(patch);
	}

	return {
		host,
		root,
		update(patch: Partial<P>) {
			if (destroyed) return;
			pendingPatch = { ...pendingPatch, ...patch };
			if (updateQueued) return;
			updateQueued = true;
			// A page callback can re-enter the injected coordinator while Svelte is
			// evaluating a derived/template reaction. Mutating the rune-backed props
			// synchronously in that stack throws state_unsafe_mutation. A microtask
			// preserves same-tick batching while moving the write outside the reaction.
			queueMicrotask(flushPendingUpdate);
		},
		destroy() {
			if (destroyed) return;
			destroyed = true;
			pendingPatch = null;
			unmount(instance);
			host.remove();
		},
	};
}

/** Mount the passive HUD dock (bottom-left). */
export function mountHud(opts: HudMountOptions): MountHandle<HudProps> {
	return mountInShadow<HudProps>(Hud, HUD_HOST_VALUE, opts);
}

/** Mount the keybind overlay (centered panel, toggled via `open`). */
export function mountOverlay(opts: OverlayMountOptions): MountHandle<OverlayProps> {
	return mountInShadow<OverlayProps>(BindsOverlay, OVERLAY_HOST_VALUE, opts);
}

/** Mount the transient auto-load toast surface (always present, like the HUD). */
export function mountToast(opts: ToastMountOptions): MountHandle<ToastProps> {
	return mountInShadow<ToastProps>(Toast, TOAST_HOST_VALUE, opts);
}
