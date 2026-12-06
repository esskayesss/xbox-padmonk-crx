// Shared, framework-free types for the padmonk core.
//
// An input id is a string key identifying a physical input:
//   - KeyboardEvent.code (e.g. "KeyW", "Space", "ArrowUp", "Backquote")
//   - "Mouse0".."Mouse4" (Left / Middle / Right / 4 / 5)
//   - "WheelUp" / "WheelDown"

import type { Locale } from '../paraglide/runtime.js';

/** Press a virtual gamepad button by index. */
export interface ButtonAction {
	t: 'b';
	/** Button index into the W3C "standard" layout (0..16). */
	i: number;
}

/** Deflect a virtual gamepad axis to a fixed direction while held. */
export interface AxisAction {
	t: 'a';
	/** Axis index: 0 = LX, 1 = LY (2/3 are mouse-driven, never bound). */
	a: 0 | 1;
	/** Deflection direction: -1 or +1. */
	v: -1 | 1;
}

export type Action = ButtonAction | AxisAction;

/** input id -> action. */
export type Bindings = Record<string, Action>;

/** A keyboard chord used for toggle / help shortcuts. */
export interface Combo {
	/** KeyboardEvent.code of the non-modifier key. */
	code: string;
	ctrl: boolean;
	alt: boolean;
	shift: boolean;
	meta: boolean;
}

/** Full persisted configuration. */
export interface Config {
	enabled: boolean;
	/** Show the passive in-game HUD dock (bottom-left). */
	showHud: boolean;
	/** Active UI language. Threaded to every i18n call site as an explicit option. */
	locale: Locale;
	/** Mouse pixels -> stick deflection per 60Hz frame. */
	sensitivity: number;
	/** Vertical-to-horizontal aim scale applied before radial shaping; 1 = 1:1. */
	verticalScale: number;
	/** Stick smoothing window factor: 0 = instant 1-frame 1:1, ->1 = smooth/laggy. */
	smoothing: number;
	/** Minimum non-zero stick output; clears in-game deadzones. */
	aimMin: number;
	/** Aim response curve: <1 boosts fine motion, 1 linear, >1 slower start. */
	aimCurve: number;
	invertY: boolean;
	lockPointerOnClick: boolean;
	/** Request raw unaccelerated mouse deltas (`unadjustedMovement: true`) when locking pointer. */
	rawMouseInput: boolean;
	/**
	 * Optional per-profile activation input for temporary mouse→left-stick mode.
	 * KeyboardEvent.code or Mouse0..Mouse4; null when unbound. Never wheel.
	 */
	mouseLStickInput: string | null;
	/** Hold while pressed, or toggle latch on fresh non-repeat press. */
	mouseLStickMode: 'hold' | 'toggle';
	toggleCombo: Combo;
	helpCombo: Combo;
	/** Optional custom cursor-release shortcut; omits auto browser-aware default (Esc / Shift+F8). */
	unlockCombo?: Combo;
	bindings: Bindings;
}

/** Last active mouse-aim routing target tracked by the mapper. */
export type AimTarget = 'rstick' | 'lstick' | 'suppressed';

/**
 * Live virtual-pad state (mutated each animation frame by the mapper).
 *
 * Design choice: the input accumulators (`held`, `mouseDX`, `mouseDY`) live on
 * the SAME struct as the pad outputs rather than a separate `InputState`. The
 * legacy runtime kept them as sibling closures and the per-frame tick read/wrote
 * both, so a single mutable object keeps the mapper signature minimal —
 * `step(config, state, now)` — and avoids threading two objects through every
 * call. The input fields are write-only from the capture layer; the mapper
 * consumes + zeroes mouse deltas and reads `held` each frame.
 */
export interface GamepadState {
	connected: boolean;
	/** Reserved virtual slot for current connection; null while disconnected. */
	virtualIndex: number | null;
	/** Analog button values 0..1, length BUTTON_COUNT. */
	buttons: number[];
	/** Axis values -1..1, length AXIS_COUNT. */
	axes: Float64Array;
	timestamp: number;
	/** Input accumulator: input ids currently pressed (filled by capture layer). */
	held: Set<string>;
	/** Input accumulator: pending horizontal mouse delta (pixels) since last tick. */
	mouseDX: number;
	/** Input accumulator: pending vertical mouse delta (pixels) since last tick. */
	mouseDY: number;
	/** Aim integrator: smoothed normalized 60Hz stick-velocity vector ([-1, 1] radial), X. Internal to the mapper. */
	velX: number;
	/** Aim integrator: smoothed normalized 60Hz stick-velocity vector ([-1, 1] radial), Y. Internal to the mapper. */
	velY: number;
	/** Aim integrator: timestamp of the last mapper tick (ms); 0 before first tick. */
	lastAimT: number;
	/** Aim integrator: timestamp of the last frame that carried real mouse input (ms). */
	lastMoveT: number;
	/** Aim integrator: gap between the last two frames carrying real mouse input (ms). */
	lastMoveGapMs: number;
	/** Aim integrator: last active mouse-aim routing target. Internal to the mapper. */
	aimTarget: AimTarget | null;
	/**
	 * Hold-mode physical down for mouse→LStick activation. Cleared on blur/disable.
	 * Separate from `held` so activation is not a controller Action/Bindings entry.
	 */
	mouseLStickHoldDown: boolean;
	/**
	 * Toggle-mode latch for mouse→LStick. Survives blur, pointer-lock loss, and
	 * disable/re-enable. Reset on profile switch, reload, bind removal, next press.
	 */
	mouseLStickToggleOn: boolean;
}

/** A single remappable control in the controller-actions registry. */
export interface ControllerAction {
	/** Stable key, e.g. "btn.a", "stick.left.up". */
	id: string;
	/** i18n message key for the human label, e.g. "action_btn_a", "action_stick_up". */
	label: string;
	/** Group identity — a stable i18n message key (see GROUP_TITLES). */
	group: string;
	/** The action produced when a bound input is held. */
	action: Action;
	/** bind-icon filename (no path), resolved against assets/bind-icons/. */
	icon?: string;
	/** Default input ids bound to this action. */
	defaultInputs: string[];
}

/** An options-page group: a titled section of controller actions. */
export interface ControllerGroup {
	/** Resolved, display-ready section title (already localized). */
	title: string;
	/** Optional resolved descriptive text (e.g. the mouse-driven right stick). */
	info?: string;
	items: ControllerAction[];
}
