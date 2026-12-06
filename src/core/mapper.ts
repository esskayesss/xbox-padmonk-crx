// Pure per-frame mapping tick: resolve held inputs + mouse delta into pad state.
// No side effects beyond mutating the passed state's buttons/axes/timestamp and
// consuming (zeroing) its mouse delta. Deterministic + unit-testable.

import { AIM_UNSET, AXIS } from './constants';

export { AIM_UNSET };
import { AIM_LIMITS } from './aim-settings';
import { DEFAULT_CONFIG } from './config';
import { clearMouseAim } from './gamepad-state';
import { clamp } from './math';
import type { AimTarget, Config, GamepadState } from './types';

const MIN_TAU_MS = 8;
const IDLE_HOLD_MS = 30;
const IDLE_FADE_MS = 60;
const REST_RAW_THRESHOLD = 0.02;
/** Upper bound on one tick's dt: GC pauses / tab resume must not divide deltas by seconds. */
const MAX_DT_MS = 250;

/**
 * Aim response curve: shapes a raw normalized mouse delta into a stick output.
 * Lifts tiny deltas above in-game stick deadzones (via `aimMin` floor) and
 * applies a power curve (`aimCurve` < 1 boosts fine motion). Sign-preserving,
 * clamped to [-1, 1]. Exported for unit testing.
 */
export function aimResponse(
	raw: number,
	aimMin = DEFAULT_CONFIG.aimMin,
	aimCurve = DEFAULT_CONFIG.aimCurve,
): number {
	const value = clamp(raw, -1, 1);
	const magnitude = Math.abs(value);
	if (magnitude === 0) return 0;
	const min = clamp(aimMin, AIM_LIMITS.aimMin.min, AIM_LIMITS.aimMin.max);
	const curve = clamp(aimCurve, AIM_LIMITS.aimCurve.min, AIM_LIMITS.aimCurve.max);
	const shaped = magnitude ** curve;
	return Math.sign(value) * clamp(min + (1 - min) * shaped, 0, 1);
}

/** True when hold/toggle activation is latched for mouse→LStick routing. */
export function isMouseLStickActive(config: Config, state: GamepadState): boolean {
	if (!config.mouseLStickInput) return false;
	return config.mouseLStickMode === 'toggle'
		? state.mouseLStickToggleOn
		: state.mouseLStickHoldDown;
}

function setAxis(axes: Float64Array, index: number, value: number): boolean {
	const clean = value === 0 ? 0 : value;
	if (axes[index] === clean) return false;
	axes[index] = clean;
	return true;
}

const heldScratch = {
	acc0: 0,
	acc1: 0,
	hasKeyboardLStick: false,
	buttonsChanged: false,
};

function applyHeldInputs(config: Config, state: GamepadState): void {
	const buttons = state.buttons;
	let pressedMask = 0;
	let acc0 = 0;
	let acc1 = 0;
	let hasKeyboardLStick = false;

	for (const id of state.held) {
		const b = config.bindings[id];
		if (!b) continue;
		if (b.t === 'b') {
			if (b.i >= 0 && b.i < buttons.length) {
				pressedMask |= 1 << b.i;
			}
		} else if (b.t === 'a') {
			// Any held LStick bind (even opposing cancel) owns the whole stick.
			hasKeyboardLStick = true;
			if (b.a === AXIS.LX) acc0 += b.v;
			else acc1 += b.v;
		}
	}

	let buttonsChanged = false;
	for (let i = 0; i < buttons.length; i++) {
		const next = (pressedMask & (1 << i)) !== 0 ? 1 : 0;
		if (buttons[i] !== next) {
			buttons[i] = next;
			buttonsChanged = true;
		}
	}

	heldScratch.acc0 = acc0;
	heldScratch.acc1 = acc1;
	heldScratch.hasKeyboardLStick = hasKeyboardLStick;
	heldScratch.buttonsChanged = buttonsChanged;
}

function resolveAimTarget(
	config: Config,
	state: GamepadState,
	hasKeyboardLStick: boolean,
): AimTarget {
	if (!isMouseLStickActive(config, state)) return 'rstick';
	return hasKeyboardLStick ? 'suppressed' : 'lstick';
}

/**
 * Synchronously reflect held buttons, keyboard LStick bindings, and aim-mode
 * transitions (or post-clear zeroing) without advancing `lastAimT`, consuming
 * pending mouse deltas (unless mode switches or is suppressed), or perturbing
 * `velX/velY`. Used by DOM/config event edges so clicks never fabricate tiny
 * `dtMs` spikes mid-aim.
 */
export function syncInputs(config: Config, state: GamepadState, now: number): void {
	applyHeldInputs(config, state);
	const nextTarget = resolveAimTarget(config, state, heldScratch.hasKeyboardLStick);
	const targetChanged = state.aimTarget !== null && state.aimTarget !== nextTarget;
	if (targetChanged || nextTarget === 'suppressed') {
		clearMouseAim(state);
	}
	state.aimTarget = nextTarget;

	const aimCleared = state.lastAimT < 0;
	const axes = state.axes;
	let changed = heldScratch.buttonsChanged;

	if (nextTarget === 'lstick') {
		if (targetChanged || aimCleared) {
			if (setAxis(axes, AXIS.LX, 0)) changed = true;
			if (setAxis(axes, AXIS.LY, 0)) changed = true;
		}
		if (setAxis(axes, AXIS.RX, 0)) changed = true;
		if (setAxis(axes, AXIS.RY, 0)) changed = true;
	} else if (nextTarget === 'suppressed') {
		if (setAxis(axes, AXIS.LX, clamp(heldScratch.acc0, -1, 1))) changed = true;
		if (setAxis(axes, AXIS.LY, clamp(heldScratch.acc1, -1, 1))) changed = true;
		if (setAxis(axes, AXIS.RX, 0)) changed = true;
		if (setAxis(axes, AXIS.RY, 0)) changed = true;
	} else {
		if (setAxis(axes, AXIS.LX, clamp(heldScratch.acc0, -1, 1))) changed = true;
		if (setAxis(axes, AXIS.LY, clamp(heldScratch.acc1, -1, 1))) changed = true;
		if (targetChanged || aimCleared) {
			if (setAxis(axes, AXIS.RX, 0)) changed = true;
			if (setAxis(axes, AXIS.RY, 0)) changed = true;
		}
	}

	if (changed) state.timestamp = now;
}

/**
 * Advance the virtual pad by one animation frame. Mutates `state` in place:
 *   - buttons: 0/1 from held button bindings
 *   - axes[0,1] (left stick): held axis bindings, or mouse while LStick mode active
 *   - axes[2,3] (right stick): radial mouse velocity unless LStick mode routes mouse away
 *   - mouseDX/mouseDY: consumed (zeroed); velX/velY/lastAimT: aim integrator state
 *   - timestamp: set to `now` only when visible button/axis output changes
 */
export function step(config: Config, state: GamepadState, now: number): void {
	applyHeldInputs(config, state);
	const axes = state.axes;
	let changed = heldScratch.buttonsChanged;

	const nextTarget = resolveAimTarget(config, state, heldScratch.hasKeyboardLStick);
	const prevTarget = state.aimTarget;
	state.aimTarget = nextTarget;

	if (nextTarget === 'suppressed') {
		clearMouseAim(state);
		if (setAxis(axes, AXIS.LX, clamp(heldScratch.acc0, -1, 1))) changed = true;
		if (setAxis(axes, AXIS.LY, clamp(heldScratch.acc1, -1, 1))) changed = true;
		if (setAxis(axes, AXIS.RX, 0)) changed = true;
		if (setAxis(axes, AXIS.RY, 0)) changed = true;
		if (changed) state.timestamp = now;
		return;
	}

	if (prevTarget !== null && prevTarget !== nextTarget && prevTarget !== 'suppressed') {
		clearMouseAim(state);
	}

	const dtMs = state.lastAimT >= 0 ? clamp(now - state.lastAimT, 1, MAX_DT_MS) : 1000 / 60;
	state.lastAimT = now;
	const dtS = dtMs / 1000;

	if (state.mouseDX !== 0 || state.mouseDY !== 0) state.lastMoveT = now;
	const idleMs = state.lastMoveT >= 0 ? Math.max(0, now - state.lastMoveT) : Infinity;

	const instVx = state.mouseDX / dtS;
	const instVy = state.mouseDY / dtS;
	state.mouseDX = 0;
	state.mouseDY = 0;

	// 8ms minimum time constant keeps smoothing=0 crisp (~88% in one 60Hz frame)
	// while bridging a single missed 125Hz mouse report on 144Hz–240Hz displays
	// so the stick never blinks to 0 mid-sweep.
	const tauMs =
		MIN_TAU_MS + clamp(config.smoothing, AIM_LIMITS.smoothing.min, AIM_LIMITS.smoothing.max) * 240;
	const a = 1 - Math.exp(-dtMs / tauMs);
	state.velX += a * (instVx - state.velX);
	state.velY += a * (instVy - state.velY);

	const activeFactor =
		idleMs <= IDLE_HOLD_MS ? 1 : clamp(1 - (idleMs - IDLE_HOLD_MS) / IDLE_FADE_MS, 0, 1);
	const effectiveMin =
		clamp(config.aimMin, AIM_LIMITS.aimMin.min, AIM_LIMITS.aimMin.max) * activeFactor;
	const sensitivity = clamp(
		config.sensitivity,
		AIM_LIMITS.sensitivity.min,
		AIM_LIMITS.sensitivity.max,
	);
	const baseCurve = clamp(config.aimCurve, AIM_LIMITS.aimCurve.min, AIM_LIMITS.aimCurve.max);
	const effectiveCurve = baseCurve < 1 ? 1 - (1 - baseCurve) * activeFactor : baseCurve;

	const invertYSign = nextTarget === 'rstick' && config.invertY ? -1 : 1;
	const rawX = (state.velX / 60) * sensitivity;
	const rawY = (state.velY / 60) * sensitivity * invertYSign;
	const rawMag = Math.hypot(rawX, rawY);

	let nx = 0;
	let ny = 0;
	if (activeFactor === 0 && rawMag < REST_RAW_THRESHOLD) {
		state.velX = 0;
		state.velY = 0;
	} else if (rawMag > 0) {
		const outMag = aimResponse(rawMag, effectiveMin, effectiveCurve);
		const scale = outMag / rawMag;
		nx = clamp(rawX * scale, -1, 1);
		ny = clamp(rawY * scale, -1, 1);
	}

	if (nextTarget === 'lstick') {
		if (setAxis(axes, AXIS.LX, nx)) changed = true;
		if (setAxis(axes, AXIS.LY, ny)) changed = true;
		if (setAxis(axes, AXIS.RX, 0)) changed = true;
		if (setAxis(axes, AXIS.RY, 0)) changed = true;
	} else {
		if (setAxis(axes, AXIS.LX, clamp(heldScratch.acc0, -1, 1))) changed = true;
		if (setAxis(axes, AXIS.LY, clamp(heldScratch.acc1, -1, 1))) changed = true;
		if (setAxis(axes, AXIS.RX, nx)) changed = true;
		if (setAxis(axes, AXIS.RY, ny)) changed = true;
	}

	if (changed) state.timestamp = now;
}
