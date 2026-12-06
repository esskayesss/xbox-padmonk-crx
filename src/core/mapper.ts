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

const FRAME_MS = 1000 / 60;
const MIN_TAU_MS = 8;
const MAX_SMOOTH_MS = 120;
const MIN_ACTIVE_MS = 16;
const MAX_ACTIVE_MS = 45;
const MAX_GAP_HOLD_INPUT_MS = 75;
const MAX_GAP_ACTIVE_MS = 80;
const REST_AXIS_THRESHOLD = 0.02;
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

	const dtMs = state.lastAimT >= 0 ? clamp(now - state.lastAimT, 1, MAX_DT_MS) : FRAME_MS;
	state.lastAimT = now;
	const dtS = dtMs / 1000;

	const dx = state.mouseDX;
	const dy = state.mouseDY;
	state.mouseDX = 0;
	state.mouseDY = 0;

	if (dx !== 0 || dy !== 0) {
		if (state.lastMoveT >= 0) {
			const gap = now - state.lastMoveT;
			if (gap > 0) state.lastMoveGapMs = gap;
		}
		state.lastMoveT = now;
	}
	const idleMs = state.lastMoveT >= 0 ? Math.max(0, now - state.lastMoveT) : Infinity;

	const sensitivity = clamp(
		config.sensitivity,
		AIM_LIMITS.sensitivity.min,
		AIM_LIMITS.sensitivity.max,
	);
	const verticalScale =
		nextTarget === 'rstick'
			? clamp(config.verticalScale, AIM_LIMITS.verticalScale.min, AIM_LIMITS.verticalScale.max)
			: 1;
	const smoothing = clamp(config.smoothing, AIM_LIMITS.smoothing.min, AIM_LIMITS.smoothing.max);
	const curve = clamp(config.aimCurve, AIM_LIMITS.aimCurve.min, AIM_LIMITS.aimCurve.max);

	// Normalized 60Hz stick-velocity vector with pre-radial Y/X scaling.
	const instVx = (dx / dtS / 60) * sensitivity;
	const instVy = (dy / dtS / 60) * sensitivity * verticalScale;

	// Rotationally symmetric 2D EMA velocity filter (no burst queue, no sign-flip wipes).
	const tauMs = MIN_TAU_MS + smoothing * MAX_SMOOTH_MS;
	const a = 1 - Math.exp(-dtMs / tauMs);
	let vx = state.velX + a * (instVx - state.velX);
	let vy = state.velY + a * (instVy - state.velY);

	// Radial clamp on internal velocity (<= 1.0): preserves exact direction and
	// prevents post-flick cruise control at any sensitivity or smoothing level.
	let velMag = Math.hypot(vx, vy);
	if (velMag > 1) {
		const scale = 1 / velMag;
		vx *= scale;
		vy *= scale;
		velMag = 1;
	}

	const baseActiveMs = clamp(tauMs * 1.5, MIN_ACTIVE_MS, MAX_ACTIVE_MS);
	const gapHoldMs = state.lastMoveGapMs <= MAX_GAP_HOLD_INPUT_MS ? state.lastMoveGapMs * 1.25 : 0;
	const activeMs = Math.min(MAX_GAP_ACTIVE_MS, Math.max(baseActiveMs, gapHoldMs));
	const active = idleMs < activeMs;
	const min = active ? clamp(config.aimMin, AIM_LIMITS.aimMin.min, AIM_LIMITS.aimMin.max) : 0;

	const invertYSign = nextTarget === 'rstick' && config.invertY ? -1 : 1;
	let nx = 0;
	let ny = 0;

	if (velMag > 0) {
		if (!active && velMag < REST_AXIS_THRESHOLD) {
			vx = 0;
			vy = 0;
		} else {
			// Linearize tail once inactive so concave fine-aim boost never stretches post-stop glide.
			const outMag = aimResponse(velMag, min, active ? curve : 1);
			nx = (vx / velMag) * outMag;
			ny = (vy / velMag) * outMag * invertYSign;
		}
	}

	state.velX = vx;
	state.velY = vy;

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
