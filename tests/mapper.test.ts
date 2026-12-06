import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import { BUTTON_COUNT } from '../src/core/constants';
import { createGamepadState } from '../src/core/gamepad-state';
import { aimResponse, isMouseLStickActive, step, syncInputs } from '../src/core/mapper';
import type { Config } from '../src/core/types';

function cfg(overrides: Partial<Config> = {}): Config {
	return { ...DEFAULT_CONFIG, ...overrides };
}

describe('mapper.step — left stick', () => {
	it('holding KeyW deflects LY to -1', () => {
		const s = createGamepadState();
		s.held.add('KeyW');
		step(cfg(), s, 1);
		expect(s.axes[1]).toBeCloseTo(-1, 6);
		expect(s.axes[0]).toBe(0);
	});

	it('opposing W+S cancels to 0', () => {
		const s = createGamepadState();
		s.held.add('KeyW');
		s.held.add('KeyS');
		step(cfg(), s, 1);
		expect(s.axes[1]).toBe(0);
	});

	it('diagonal W+D clamps each axis independently to full deflection (legacy feel)', () => {
		const s = createGamepadState();
		s.held.add('KeyW'); // LY -1
		s.held.add('KeyD'); // LX +1
		step(cfg(), s, 1);
		// legacy parity: each axis reaches its full ±1 (diagonal magnitude ~1.41),
		// NOT radially clamped to ~0.707 — restores the original movement feel.
		expect(s.axes[0]).toBeCloseTo(1, 6); // LX +1
		expect(s.axes[1]).toBeCloseTo(-1, 6); // LY -1
		expect(Math.hypot(s.axes[0], s.axes[1])).toBeCloseTo(Math.SQRT2, 6);
	});

	it('button binding sets the mapped button to 1', () => {
		const s = createGamepadState();
		s.held.add('Space'); // A = index 0
		step(cfg(), s, 1);
		expect(s.buttons[0]).toBe(1);
		expect(s.buttons[1]).toBe(0);
	});
});

describe('mapper.step — right stick (mouse)', () => {
	it('invertY flips the ryTarget sign', () => {
		const a = createGamepadState();
		a.mouseDY = 100;
		step(cfg({ smoothing: 0, invertY: false }), a, 16);
		const normal = a.axes[3];

		const b = createGamepadState();
		b.mouseDY = 100;
		step(cfg({ smoothing: 0, invertY: true }), b, 16);
		const inverted = b.axes[3];

		expect(Math.sign(normal)).toBe(-Math.sign(inverted));
		expect(normal).toBeCloseTo(-inverted, 6);
	});

	it('ramps up while the mouse moves, then fully recenters after it stops (no coast)', () => {
		const s = createGamepadState();
		const c = cfg({ smoothing: 0.25 });
		const dt = 1000 / 180; // 180fps
		let t = 0;
		const up: number[] = [];
		for (let i = 0; i < 20; i++) {
			s.mouseDX = 8;
			t += dt;
			step(c, s, t);
			up.push(s.axes[2]);
		}
		expect(up[0]).toBeGreaterThan(0);
		expect(up[up.length - 1]).toBeGreaterThan(up[0]); // velocity EMA ramped up
		// mouse stops: the stick must decay back to exactly 0, not coast forever
		for (let i = 0; i < 120; i++) {
			s.mouseDX = 0;
			t += dt;
			step(c, s, t);
		}
		expect(s.axes[2]).toBe(0);
		expect(s.velX).toBe(0);
	});

	it('does not blink to 0 on a single event-less frame mid-motion', () => {
		const s = createGamepadState();
		const c = cfg({ smoothing: 0.25 });
		const dt = 1000 / 180;
		let t = 0;
		for (let i = 0; i < 10; i++) {
			s.mouseDX = 8;
			t += dt;
			step(c, s, t);
		}
		const moving = s.axes[2];
		expect(moving).toBeGreaterThan(0.1);
		// one frame where no mousemove arrived (180fps outruns the mouse event rate)
		s.mouseDX = 0;
		t += dt;
		step(c, s, t);
		// barely dips — must NOT collapse toward origin (the old per-frame bug)
		expect(s.axes[2]).toBeGreaterThan(moving * 0.8);
	});

	it('framerate-independent: same hand speed yields ~same deflection at 60 vs 180fps', () => {
		const run = (dtMs: number, pxPerFrame: number): number => {
			const s = createGamepadState();
			const c = cfg({ smoothing: 0.25 });
			let t = 0;
			for (let i = 0; i < 80; i++) {
				s.mouseDX = pxPerFrame;
				t += dtMs;
				step(c, s, t);
			}
			return s.axes[2];
		};
		// 24px/60fps and 8px/180fps are both 1440 px/s of hand motion
		const at60 = run(1000 / 60, 24);
		const at180 = run(1000 / 180, 8);
		expect(at180).toBeCloseTo(at60, 2);
	});

	it('recenters with a smooth ramp, not a floored plateau (no hard snap)', () => {
		const s = createGamepadState();
		const c = cfg({ smoothing: 0.25 });
		const dt = 1000 / 180;
		let t = 0;
		for (let i = 0; i < 30; i++) {
			s.mouseDX = 20;
			t += dt;
			step(c, s, t);
		}
		expect(s.axes[2]).toBeGreaterThan(0.12); // strongly deflected while moving
		const tail: number[] = [];
		for (let i = 0; i < 120; i++) {
			s.mouseDX = 0;
			t += dt;
			step(c, s, t);
			tail.push(s.axes[2]);
		}
		// once idle, the floor drops so output rides the decaying velocity DOWN through
		// the sub-aimMin region instead of holding 0.12 then snapping.
		expect(tail.some((v) => v > 0 && v < 0.12)).toBe(true);
		expect(tail[tail.length - 1]).toBe(0); // fully settled
	});

	it('registers small/slow motion instead of deadzoning it (symmetric X and Y)', () => {
		const dt = 1000 / 180;
		const run = (axis: 'x' | 'y'): number => {
			const s = createGamepadState();
			const c = cfg({ smoothing: 0.25 });
			let t = 0;
			// slow creep ~0.3px/frame (~55px/s) — below the old magnitude deadzone,
			// which silently dropped it (worst on the smaller-motion vertical axis).
			for (let i = 0; i < 40; i++) {
				if (axis === 'x') s.mouseDX = 0.3;
				else s.mouseDY = 0.3;
				t += dt;
				step(c, s, t);
			}
			return axis === 'x' ? s.axes[2] : s.axes[3];
		};
		const x = run('x');
		const y = run('y');
		expect(x).toBeGreaterThan(0); // small motion is NOT dropped
		expect(y).toBeGreaterThan(0);
		expect(y).toBeCloseTo(x, 6); // perfectly symmetric
	});

	it('deadzone snap: residue < 0.005 collapses to 0', () => {
		const s = createGamepadState();
		// seed a tiny residual right-stick value, then tick with no mouse input
		s.axes[2] = 0.004;
		s.axes[3] = -0.004;
		step(cfg({ smoothing: 0.9 }), s, 1);
		expect(s.axes[2]).toBe(0);
		expect(s.axes[3]).toBe(0);
	});

	it('consumes (zeroes) the pending mouse delta each tick', () => {
		const s = createGamepadState();
		s.mouseDX = 50;
		s.mouseDY = -50;
		step(cfg(), s, 1);
		expect(s.mouseDX).toBe(0);
		expect(s.mouseDY).toBe(0);
	});

	it('leaves timestamp alone when output is unchanged', () => {
		const s = createGamepadState();
		step(cfg(), s, 1234);
		expect(s.timestamp).toBe(0);
	});

	it('sets timestamp to now when output changes', () => {
		const s = createGamepadState();
		s.held.add('Space');
		step(cfg(), s, 1234);
		expect(s.timestamp).toBe(1234);
		step(cfg(), s, 1250);
		expect(s.timestamp).toBe(1234);
		s.held.delete('Space');
		step(cfg(), s, 1300);
		expect(s.timestamp).toBe(1300);
	});
});

describe('mapper.step — mouse to left stick', () => {
	const activeCfg = (overrides: Partial<Config> = {}): Config =>
		cfg({
			mouseLStickInput: 'KeyV',
			mouseLStickMode: 'hold',
			smoothing: 0,
			...overrides,
		});

	it('inactive mouse path still drives only RX/RY', () => {
		const s = createGamepadState();
		s.mouseDX = 100;
		step(activeCfg(), s, 16);
		expect(s.axes[0]).toBe(0);
		expect(s.axes[1]).toBe(0);
		expect(s.axes[2]).toBeGreaterThan(0);
		expect(s.axes[3]).toBe(0);
	});

	it('routes mouse to LX/LY and centers RX/RY while active', () => {
		const s = createGamepadState();
		s.mouseLStickHoldDown = true;
		s.mouseDX = 100;
		s.mouseDY = 50;
		step(activeCfg({ invertY: false }), s, 16);
		expect(s.axes[0]).toBeGreaterThan(0);
		expect(s.axes[1]).toBeGreaterThan(0);
		expect(s.axes[2]).toBe(0);
		expect(s.axes[3]).toBe(0);
	});

	it('does not apply camera invertY to mouse-driven LStick', () => {
		const a = createGamepadState();
		a.mouseLStickHoldDown = true;
		a.mouseDY = 100;
		step(activeCfg({ invertY: false }), a, 16);
		const normal = a.axes[1];

		const b = createGamepadState();
		b.mouseLStickHoldDown = true;
		b.mouseDY = 100;
		step(activeCfg({ invertY: true }), b, 16);
		expect(b.axes[1]).toBeCloseTo(normal, 6);
	});

	it('keyboard LStick wholly overrides mouse LStick while any bind is held', () => {
		const s = createGamepadState();
		s.mouseLStickHoldDown = true;
		s.held.add('KeyW'); // LY -1
		s.mouseDX = 100;
		s.mouseDY = 100;
		step(activeCfg(), s, 16);
		expect(s.axes[0]).toBe(0);
		expect(s.axes[1]).toBeCloseTo(-1, 6);
		expect(s.axes[2]).toBe(0);
		expect(s.axes[3]).toBe(0);
	});

	it('resumes mouse LStick after keyboard LStick binds release', () => {
		const s = createGamepadState();
		s.mouseLStickHoldDown = true;
		s.held.add('KeyW');
		s.mouseDX = 100;
		step(activeCfg(), s, 16);
		expect(s.axes[1]).toBeCloseTo(-1, 6);

		s.held.delete('KeyW');
		s.mouseDX = 100;
		step(activeCfg(), s, 32);
		expect(s.axes[0]).toBeGreaterThan(0);
		expect(s.axes[1]).not.toBeCloseTo(-1, 6);
		expect(s.axes[2]).toBe(0);
	});

	it('toggle latch drives active state without hold down', () => {
		const s = createGamepadState();
		s.mouseLStickToggleOn = true;
		expect(isMouseLStickActive(activeCfg({ mouseLStickMode: 'toggle' }), s)).toBe(true);
		s.mouseDX = 80;
		step(activeCfg({ mouseLStickMode: 'toggle' }), s, 16);
		expect(s.axes[0]).toBeGreaterThan(0);
		expect(s.axes[2]).toBe(0);
	});

	it('after aim clear, active toggle produces zero mouse-derived axes', () => {
		// Mirrors pointer-lock loss: integrator dropped, latch kept, next step zeros sticks.
		const s = createGamepadState();
		s.mouseLStickToggleOn = true;
		s.velX = 500;
		s.velY = 500;
		s.mouseDX = 0;
		s.mouseDY = 0;
		s.lastAimT = 0;
		s.lastMoveT = 0;
		// Explicit zero residual as clearMouseAim would leave it.
		s.velX = 0;
		s.velY = 0;
		step(activeCfg({ mouseLStickMode: 'toggle' }), s, 16);
		expect(s.axes[0]).toBe(0);
		expect(s.axes[1]).toBe(0);
		expect(s.axes[2]).toBe(0);
		expect(s.axes[3]).toBe(0);
		expect(s.mouseLStickToggleOn).toBe(true);
	});
});

describe('aimResponse', () => {
	it('returns 0 for 0 input', () => {
		expect(aimResponse(0)).toBe(0);
	});

	it('is sign-preserving', () => {
		expect(aimResponse(0.5)).toBeGreaterThan(0);
		expect(aimResponse(-0.5)).toBeLessThan(0);
	});

	it('is monotonic over [0,1]', () => {
		let prev = -Infinity;
		for (let r = 0.01; r <= 1; r += 0.01) {
			const v = aimResponse(r);
			expect(v).toBeGreaterThanOrEqual(prev);
			prev = v;
		}
	});

	it('applies the aimMin floor for any nonzero input', () => {
		// curve clamps to >=0.25; even a tiny input lands at/above the floor
		const tiny = aimResponse(0.0001, 0.2, 0.75);
		expect(Math.abs(tiny)).toBeGreaterThanOrEqual(0.2 - 1e-9);
	});

	it('curve < 1 boosts small inputs vs linear', () => {
		const boosted = aimResponse(0.25, 0, 0.5);
		const linear = aimResponse(0.25, 0, 1);
		expect(boosted).toBeGreaterThan(linear);
	});

	it('clamps raw input to [-1,1]', () => {
		expect(aimResponse(5)).toBeCloseTo(aimResponse(1), 6);
		expect(aimResponse(-5)).toBeCloseTo(aimResponse(-1), 6);
	});
});

describe('mapper.step — Phase 2 aim engine fixes', () => {
	it('radial shaping prevents zig-zag drift on pure horizontal motion after diagonal', () => {
		const s = createGamepadState();
		const c = cfg({ smoothing: 0.25, aimMin: 0.2, aimCurve: 0.75 });
		const dt = 1000 / 120;
		let t = 0;
		// Establish diagonal velocity first
		for (let i = 0; i < 10; i++) {
			s.mouseDX = 10;
			s.mouseDY = 10;
			t += dt;
			step(c, s, t);
		}
		// Now move purely horizontally for several frames
		for (let i = 0; i < 15; i++) {
			s.mouseDX = 10;
			s.mouseDY = 0;
			t += dt;
			step(c, s, t);
		}
		// Residual Y must decay smoothly well below aimMin (never pinned to ±aimMin)
		expect(Math.abs(s.axes[3])).toBeLessThan(c.aimMin * 0.5);
		expect(s.axes[2]).toBeGreaterThan(0.2);
	});

	it('radial shaping keeps fast diagonals on unit circle and preserves angles', () => {
		const diag = createGamepadState();
		diag.mouseDX = 100;
		diag.mouseDY = 100;
		step(cfg({ smoothing: 0 }), diag, 16);
		expect(Math.hypot(diag.axes[2], diag.axes[3])).toBeLessThanOrEqual(1 + 1e-12);
		expect(diag.axes[2]).toBeCloseTo(Math.SQRT1_2, 6);
		expect(diag.axes[3]).toBeCloseTo(Math.SQRT1_2, 6);

		const angled = createGamepadState();
		angled.mouseDX = 30;
		angled.mouseDY = 10;
		step(cfg({ smoothing: 0 }), angled, 16);
		expect(angled.axes[2] / angled.axes[3]).toBeCloseTo(3, 6);
	});

	it('syncInputs updates buttons/keyboard LStick without touching aim integrator or mouse deltas', () => {
		const s = createGamepadState();
		const c = cfg({ smoothing: 0.25 });
		s.mouseDX = 16;
		step(c, s, 100);
		const prevAimT = s.lastAimT;
		const prevMoveT = s.lastMoveT;
		const prevVelX = s.velX;
		const prevVelY = s.velY;
		const prevRx = s.axes[2];
		const prevRy = s.axes[3];

		// Mouse event + button click arrive 0.2ms after last rAF tick
		s.mouseDX = 12;
		s.mouseDY = -4;
		s.held.add('Space');
		s.held.add('KeyW');
		syncInputs(c, s, 100.2);

		expect(s.buttons[0]).toBe(1);
		expect(s.axes[1]).toBe(-1);
		expect(s.timestamp).toBe(100.2);
		expect(s.lastAimT).toBe(prevAimT);
		expect(s.lastMoveT).toBe(prevMoveT);
		expect(s.mouseDX).toBe(12);
		expect(s.mouseDY).toBe(-4);
		expect(s.velX).toBe(prevVelX);
		expect(s.velY).toBe(prevVelY);
		expect(s.axes[2]).toBe(prevRx);
		expect(s.axes[3]).toBe(prevRy);
	});

	it('100ms frame hitch does not double velocity or spike stick deflection', () => {
		const s = createGamepadState();
		const c = cfg({ smoothing: 0.25 });
		let t = 0;
		// Steady 600 px/s at 60Hz (10px per 16.67ms)
		for (let i = 0; i < 40; i++) {
			s.mouseDX = 10;
			t += 1000 / 60;
			step(c, s, t);
		}
		const steadyAxis = s.axes[2];
		const steadyVel = s.velX;

		// 100ms hitch carrying equivalent 60px (still 600 px/s)
		s.mouseDX = 60;
		t += 100;
		step(c, s, t);
		expect(s.velX).toBeCloseTo(steadyVel, 1);
		expect(s.axes[2]).toBeCloseTo(steadyAxis, 3);
	});

	it('settles smoothly without an abrupt cliff at 60ms', () => {
		const s = createGamepadState();
		const c = cfg({ smoothing: 0.5, aimMin: 0.3, aimCurve: 1 });
		let t = 0;
		for (let i = 0; i < 30; i++) {
			s.mouseDX = 16;
			t += 16;
			step(c, s, t);
		}
		let prev = s.axes[2];
		let maxDrop = 0;
		for (let i = 0; i < 40; i++) {
			t += 16;
			step(c, s, t);
			const drop = prev - s.axes[2];
			if (drop > maxDrop) maxDrop = drop;
			prev = s.axes[2];
		}
		expect(maxDrop).toBeLessThan(0.12);
		expect(s.axes[2]).toBe(0);
	});

	it('settles to true zero within 1s even at low aimCurve (0.25) and high smoothing (0.95)', () => {
		const s = createGamepadState();
		const c = cfg({ smoothing: 0.95, aimCurve: 0.25, aimMin: 0.2 });
		let t = 0;
		const dt = 1000 / 60;
		for (let i = 0; i < 60; i++) {
			s.mouseDX = 60;
			t += dt;
			step(c, s, t);
		}
		expect(s.axes[2]).toBeGreaterThan(0.5);

		for (let i = 0; i < 60; i++) {
			t += dt;
			step(c, s, t);
		}
		expect(s.axes[2]).toBe(0);
		expect(s.velX).toBe(0);
	});

	it('smoothing = 0 reaches >85% on frame 1, bridges missed 180Hz mouse events, and stays framerate-independent', () => {
		const s60 = createGamepadState();
		const s180 = createGamepadState();
		const c = cfg({ smoothing: 0, aimMin: 0, aimCurve: 1 });

		// Establish initial frame timestamp (at t=1000) before measuring dt-based step
		step(c, s60, 1000);
		step(c, s180, 1000);

		const expected = aimResponse((1440 / 60) * c.sensitivity, 0, 1);

		// Frame 1 at 60Hz: >85% immediate response (vs ~49% with legacy 25ms floor)
		s60.mouseDX = 24;
		step(c, s60, 1000 + 1000 / 60);
		expect(s60.axes[2]).toBeGreaterThan(expected * 0.85);

		// At 180Hz, a single event-less frame mid-sweep does not blink stick to 0
		s180.mouseDX = 8;
		step(c, s180, 1000 + 1000 / 180);
		s180.mouseDX = 0;
		step(c, s180, 1000 + 2000 / 180);
		expect(s180.axes[2]).toBeGreaterThan(0);

		// Steady 1440 px/s sweeps converge to the same target across refresh rates
		let t60 = 1000 + 1000 / 60;
		for (let i = 0; i < 10; i++) {
			s60.mouseDX = 24;
			t60 += 1000 / 60;
			step(c, s60, t60);
		}
		let t180 = 1000 + 2000 / 180;
		for (let i = 0; i < 30; i++) {
			s180.mouseDX = 8;
			t180 += 1000 / 180;
			step(c, s180, t180);
		}
		expect(s60.axes[2]).toBeCloseTo(expected, 4);
		expect(s180.axes[2]).toBeCloseTo(expected, 4);

		// Settles cleanly to 0 after stopping
		for (let i = 0; i < 10; i++) {
			t60 += 1000 / 60;
			step(c, s60, t60);
		}
		expect(s60.axes[2]).toBe(0);
		expect(s60.velX).toBe(0);
	});

	it('clears stale velocity when transitioning between RStick and Mouse→LStick or while suppressed', () => {
		const c = cfg({
			mouseLStickInput: 'KeyV',
			mouseLStickMode: 'hold',
			smoothing: 0.5,
		});

		// 1. RStick -> Mouse→LStick via syncInputs clears velocity
		const s1 = createGamepadState();
		s1.mouseDX = 50;
		step(c, s1, 16);
		expect(s1.axes[2]).toBeGreaterThan(0);
		expect(s1.velX).toBeGreaterThan(0);

		s1.mouseLStickHoldDown = true;
		syncInputs(c, s1, 20);
		expect(s1.velX).toBe(0);
		expect(s1.axes[0]).toBe(0);
		expect(s1.axes[2]).toBe(0);
		step(c, s1, 32);
		expect(s1.axes[0]).toBe(0);

		// 2. RStick -> Mouse→LStick directly via step clears velocity
		const s2 = createGamepadState();
		s2.mouseDX = 50;
		step(c, s2, 16);
		s2.mouseLStickHoldDown = true;
		step(c, s2, 32);
		expect(s2.velX).toBe(0);
		expect(s2.axes[0]).toBe(0);
		expect(s2.axes[2]).toBe(0);

		// 3. Mouse→LStick -> RStick clears velocity
		s2.mouseDX = 50;
		step(c, s2, 48);
		expect(s2.axes[0]).toBeGreaterThan(0);
		s2.mouseLStickHoldDown = false;
		step(c, s2, 64);
		expect(s2.velX).toBe(0);
		expect(s2.axes[0]).toBe(0);
		expect(s2.axes[2]).toBe(0);

		// 4. Mouse motion while keyboard LStick suppresses mouse does not leak on release
		const s3 = createGamepadState();
		s3.mouseLStickHoldDown = true;
		s3.held.add('KeyW');
		s3.mouseDX = 100;
		step(c, s3, 16);
		expect(s3.velX).toBe(0);
		expect(s3.axes[1]).toBe(-1);

		s3.held.delete('KeyW');
		step(c, s3, 32);
		expect(s3.axes[0]).toBe(0);
		expect(s3.axes[1]).toBe(0);
	});

	it('ignores out-of-bounds button indices without expanding state.buttons', () => {
		const s = createGamepadState();
		const badCfg = cfg({
			bindings: {
				KeyA: { t: 'b', i: 99 },
				KeyB: { t: 'b', i: -1 },
				Space: { t: 'b', i: 0 },
			},
		});
		s.held.add('KeyA');
		s.held.add('KeyB');
		s.held.add('Space');
		step(badCfg, s, 16);
		expect(s.buttons).toHaveLength(BUTTON_COUNT);
		expect(s.buttons[0]).toBe(1);

		s.held.delete('Space');
		syncInputs(badCfg, s, 20);
		expect(s.buttons).toHaveLength(BUTTON_COUNT);
		expect(s.buttons[0]).toBe(0);
	});
});
