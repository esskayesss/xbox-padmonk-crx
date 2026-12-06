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
			const c = cfg({ smoothing: 0.25, verticalScale: 1 });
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
			const c = cfg({ smoothing: 0.25, verticalScale: 1 });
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

describe('mapper.step — 2D radial velocity aim feel', () => {
	it('preserves exact pointer angle across oblique angles and keeps fast diagonals circular', () => {
		const c = cfg({ smoothing: 0, verticalScale: 1 });
		const cases: Array<[number, number]> = [
			[1, 11], // ~84.8°
			[10, 1], // ~5.7°
			[3, 4], // 3-4-5 diagonal
			[200, 200], // saturating 45° diagonal
		];
		for (const [dx, dy] of cases) {
			const s = createGamepadState();
			s.mouseDX = dx;
			s.mouseDY = dy;
			step(c, s, 16);
			expect(Math.atan2(s.axes[3], s.axes[2])).toBeCloseTo(Math.atan2(dy, dx), 6);
		}

		const diag = createGamepadState();
		diag.mouseDX = 200;
		diag.mouseDY = 200;
		step(c, diag, 16);
		expect(Math.hypot(diag.axes[2], diag.axes[3])).toBeCloseTo(1, 6);
		expect(diag.axes[2]).toBeCloseTo(Math.SQRT1_2, 6);
		expect(diag.axes[3]).toBeCloseTo(Math.SQRT1_2, 6);
	});

	it('reaches full 1.00 radius across all 360° sectors (0% circularity notches near ±90°)', () => {
		const runCircle = (dtMs: number, stepsPerRev: number): void => {
			const c = cfg({ smoothing: 0 });
			const s = createGamepadState();
			let t = 0;
			// Saturating circular motion at constant angular velocity (two full revolutions).
			const speedPerFrame = (120 * dtMs) / (1000 / 60);
			const totalSteps = stepsPerRev * 2;
			const sectorPeaks = new Array<number>(36).fill(0);
			for (let i = 0; i < totalSteps; i++) {
				const theta = ((i % stepsPerRev) / stepsPerRev) * Math.PI * 2;
				s.mouseDX = Math.cos(theta) * speedPerFrame;
				s.mouseDY = Math.sin(theta) * speedPerFrame;
				t += dtMs;
				step(c, s, t);
				if (i >= stepsPerRev) {
					const angle = (Math.atan2(s.axes[3], s.axes[2]) + Math.PI * 2) % (Math.PI * 2);
					const sector = Math.floor((angle / (Math.PI * 2)) * 36) % 36;
					sectorPeaks[sector] = Math.max(sectorPeaks[sector], Math.hypot(s.axes[2], s.axes[3]));
				}
			}
			for (let sec = 0; sec < 36; sec++) {
				expect(sectorPeaks[sec], `sector ${sec} dropped`).toBeGreaterThanOrEqual(0.999);
			}
		};

		runCircle(1000 / 60, 72);
		runCircle(1000 / 180, 216);
	});

	it('+45° diagonal decays identically to pure +X and resists ±1px tremor', () => {
		const c = cfg({ smoothing: 0.25 });
		const dt = 1000 / 180;
		const xOnly = createGamepadState();
		const diag = createGamepadState();
		let t = 0;

		for (let i = 0; i < 25; i++) {
			xOnly.mouseDX = Math.SQRT2 * 10;
			diag.mouseDX = 10;
			diag.mouseDY = 10;
			t += dt;
			step(c, xOnly, t);
			step(c, diag, t);
		}
		expect(Math.hypot(diag.axes[2], diag.axes[3])).toBeCloseTo(xOnly.axes[2], 6);

		// Small opposing/perpendicular 1px tremor does not wipe diagonal velocity to 0
		diag.mouseDX = -1;
		diag.mouseDY = 1;
		t += dt;
		step(c, diag, t);
		expect(Math.hypot(diag.axes[2], diag.axes[3])).toBeGreaterThan(0.3);

		// Pure +45° vs pure +X equal-magnitude release follows identical decay curve
		const x2 = createGamepadState();
		const d2 = createGamepadState();
		let t2 = 0;
		for (let i = 0; i < 25; i++) {
			x2.mouseDX = Math.SQRT2 * 10;
			d2.mouseDX = 10;
			d2.mouseDY = 10;
			t2 += dt;
			step(c, x2, t2);
			step(c, d2, t2);
		}
		for (let i = 0; i < 15; i++) {
			t2 += dt;
			step(c, x2, t2);
			step(c, d2, t2);
			expect(Math.hypot(d2.axes[2], d2.axes[3])).toBeCloseTo(x2.axes[2], 6);
		}
	});

	it('has zero multi-frame post-flick cruise after huge flicks at high sensitivity', () => {
		const c = cfg({
			smoothing: 0,
			aimMin: 0,
			aimCurve: 1,
			sensitivity: (500 * 0.018) / 100,
		});
		const s = createGamepadState();
		const dt = 1000 / 60;
		step(c, s, 1000);
		s.mouseDX = 2000;
		step(c, s, 1000 + dt);
		expect(s.axes[2]).toBeCloseTo(1, 6);

		// Very next 60Hz frame drops immediately off 1.0 (no held burst plateau)
		step(c, s, 1000 + 2 * dt);
		expect(s.axes[2]).toBeLessThan(0.2);
		step(c, s, 1000 + 3 * dt);
		expect(s.axes[2]).toBe(0);
	});

	it('scales Y relative to X before radial clamping via verticalScale', () => {
		const c = cfg({ smoothing: 0, aimMin: 0, aimCurve: 1, verticalScale: 1.5 });

		// Sub-saturating oblique stroke boosts Y by 1.5x before radial normalization
		const sub = createGamepadState();
		sub.mouseDX = 10;
		sub.mouseDY = 10;
		step(c, sub, 16);
		expect(sub.axes[3] / sub.axes[2]).toBeCloseTo(1.5, 6);

		// Saturating diagonal stays strictly on the unit circle (hypot = 1.0)
		const sat = createGamepadState();
		sat.mouseDX = 200;
		sat.mouseDY = 200;
		step(c, sat, 16);
		expect(Math.hypot(sat.axes[2], sat.axes[3])).toBeCloseTo(1, 6);
		expect(sat.axes[3] / sat.axes[2]).toBeCloseTo(1.5, 6);
	});

	it('registers 1px micro-movements above aimMin for ~1 game frame without ghost linger', () => {
		const c = cfg({ smoothing: 0, verticalScale: 1, aimMin: 0.12, aimCurve: 0.75 });
		// 60Hz single 1px nudge registers cleanly then returns to 0 on next frame
		const s60 = createGamepadState();
		step(c, s60, 1000);
		s60.mouseDX = 1;
		step(c, s60, 1000 + 1000 / 60);
		expect(s60.axes[2]).toBeGreaterThanOrEqual(0.12);
		step(c, s60, 1000 + 2000 / 60);
		expect(s60.axes[2]).toBe(0);

		// 180Hz single 1px oblique nudge clears aimMin at exact angle and drains past 16ms
		const s180 = createGamepadState();
		const dt180 = 1000 / 180;
		step(c, s180, 1000);
		s180.mouseDX = 1;
		s180.mouseDY = 1;
		step(c, s180, 1000 + dt180);
		expect(Math.hypot(s180.axes[2], s180.axes[3])).toBeGreaterThanOrEqual(0.12);
		expect(Math.atan2(s180.axes[3], s180.axes[2])).toBeCloseTo(Math.PI / 4, 6);

		// Still visible within the first 16ms game-frame window
		step(c, s180, 1000 + 2 * dt180);
		expect(Math.hypot(s180.axes[2], s180.axes[3])).toBeGreaterThanOrEqual(0.12);

		// Past 16ms (next 180Hz tick at +16.67ms idle after single isolated move), snaps cleanly to 0
		step(c, s180, 1000 + 3 * dt180);
		step(c, s180, 1000 + 4 * dt180);
		expect(s180.axes[2]).toBe(0);
		expect(s180.axes[3]).toBe(0);
	});

	it('maintains continuous non-pulsing output during slow 30px/s tracking at smoothing=0', () => {
		const c = cfg({ smoothing: 0, aimMin: 0.12, aimCurve: 0.75 });
		const s = createGamepadState();
		const dt = 1000 / 60;
		const pollInterval = 1; // 1000Hz mouse
		let nextPoll = pollInterval * 0.37;
		let accum = 0;
		let t = 0;
		let zeroFrames = 0;
		let totalFrames = 0;

		for (let f = 1; f <= 120; f++) {
			t += dt;
			while (nextPoll <= t) {
				accum += (30 * pollInterval) / 1000;
				const whole = Math.floor(accum);
				if (whole > 0) {
					s.mouseDX += whole;
					accum -= whole;
				}
				nextPoll += pollInterval;
			}
			step(c, s, t);
			if (t >= 300) {
				totalFrames++;
				if (s.axes[2] === 0) zeroFrames++;
			}
		}
		expect(zeroFrames / totalFrames).toBe(0);
	});

	it('linearizes inactive decay so +75% fine-aim boost never leaves a long post-flick tail', () => {
		const c = cfg({ smoothing: 0, aimMin: 0.12, aimCurve: 0.25 });
		const s = createGamepadState();
		const dt = 1000 / 60;
		step(c, s, 1000);
		s.mouseDX = 200;
		step(c, s, 1000 + dt);
		expect(s.axes[2]).toBeCloseTo(1, 6);

		// Within 2 idle frames (~33.3ms), stick settles cleanly to 0 (not stretched to 125+ ms)
		step(c, s, 1000 + 2 * dt);
		step(c, s, 1000 + 3 * dt);
		expect(s.axes[2]).toBe(0);
	});

	it('scopes verticalScale to RStick only and leaves Mouse→LStick 1:1', () => {
		const c = cfg({
			smoothing: 0,
			aimMin: 0,
			aimCurve: 1,
			verticalScale: 1.8,
			mouseLStickInput: 'KeyV',
			mouseLStickMode: 'hold',
		});
		const rs = createGamepadState();
		rs.mouseDX = 10;
		rs.mouseDY = 10;
		step(c, rs, 16);
		expect(rs.axes[3] / rs.axes[2]).toBeCloseTo(1.8, 6);

		const ls = createGamepadState();
		ls.mouseLStickHoldDown = true;
		ls.mouseDX = 10;
		ls.mouseDY = 10;
		step(c, ls, 16);
		expect(ls.axes[1] / ls.axes[0]).toBeCloseTo(1, 6);
	});

	it('holds aimMin across active intervals (< 45ms) then drops aimMin to settle at rest', () => {
		const s = createGamepadState();
		const c = cfg({ smoothing: 0.25, aimMin: 0.12, aimCurve: 0.75 });
		step(c, s, 1000);
		s.mouseDX = 20;
		step(c, s, 1016);
		// Sparse gap of 30ms (< 45ms active window): active floor remains intact
		step(c, s, 1046);
		expect(s.axes[2]).toBeGreaterThanOrEqual(c.aimMin - 1e-9);

		// Once idle past activeMs and decayed below threshold, stick settles cleanly to 0
		let t = 1046;
		for (let i = 0; i < 60; i++) {
			t += 16;
			step(c, s, t);
		}
		expect(s.axes[2]).toBe(0);
		expect(s.velX).toBe(0);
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
