import { describe, it, expect, vi } from 'vitest';
import {
	NAV_SENTINEL_KEY,
	hasNavMouseInput,
	isNavMouseInputActive,
	isNavSentinel,
	navButtonForDirection,
	shouldArmNavGuard,
	installNavGuard,
	type NavGuardEnv,
} from '../src/content/nav-guard';

describe('nav mouse input relevance (controller + activation)', () => {
	it('treats controller-bound Mouse3/4 as relevant', () => {
		expect(isNavMouseInputActive('Mouse3', { Mouse3: { t: 'b', i: 0 } }, null)).toBe(true);
		expect(isNavMouseInputActive('Mouse4', { Mouse4: { t: 'b', i: 1 } }, null)).toBe(true);
	});

	it('treats activation-only Mouse3/4 as relevant without controller bind', () => {
		expect(isNavMouseInputActive('Mouse3', {}, 'Mouse3')).toBe(true);
		expect(isNavMouseInputActive('Mouse4', {}, 'Mouse4')).toBe(true);
		expect(isNavMouseInputActive('Mouse3', {}, 'KeyV')).toBe(false);
	});

	it('hasNavMouseInput arms when either path is present', () => {
		expect(hasNavMouseInput({}, null)).toBe(false);
		expect(hasNavMouseInput({ Mouse3: { t: 'b', i: 0 } }, null)).toBe(true);
		expect(hasNavMouseInput({}, 'Mouse4')).toBe(true);
		expect(hasNavMouseInput({ KeyW: { t: 'a', a: 1, v: -1 } }, 'KeyV')).toBe(false);
	});

	it('activation-only still satisfies shouldArmNavGuard when locked+enabled', () => {
		const navButtonBound = hasNavMouseInput({}, 'Mouse3');
		expect(shouldArmNavGuard({ enabled: true, navButtonBound, pointerLocked: true })).toBe(true);
	});
});

describe('shouldArmNavGuard', () => {
	const cases: Array<[boolean, boolean, boolean, boolean]> = [
		// enabled, navButtonBound, pointerLocked => armed
		[true, true, true, true],
		[false, true, true, false],
		[true, false, true, false],
		[true, true, false, false],
		[false, false, false, false],
	];
	for (const [enabled, navButtonBound, pointerLocked, expected] of cases) {
		it(`enabled=${enabled} bound=${navButtonBound} locked=${pointerLocked} -> ${expected}`, () => {
			expect(shouldArmNavGuard({ enabled, navButtonBound, pointerLocked })).toBe(expected);
		});
	}
});

describe('isNavSentinel', () => {
	it('recognizes our tagged sentinel', () => {
		expect(isNavSentinel({ [NAV_SENTINEL_KEY]: true, ts: 1 })).toBe(true);
	});
	it('rejects null, empty, and foreign states', () => {
		expect(isNavSentinel(null)).toBe(false);
		expect(isNavSentinel(undefined)).toBe(false);
		expect(isNavSentinel({})).toBe(false);
		expect(isNavSentinel({ xcloud: 'route' })).toBe(false);
	});
});

/** A fake history stack + popstate dispatcher to drive the guard headless. */
function makeFakeEnv(initial: unknown = null) {
	const stack: unknown[] = [initial];
	let listener: (() => void) | null = null;
	const env: NavGuardEnv = {
		getState: () => stack[stack.length - 1],
		pushSentinel: (s) => stack.push(s),
		addPopstateListener: (fn) => {
			listener = fn;
		},
		removePopstateListener: (fn) => {
			if (listener === fn) listener = null;
		},
	};
	return {
		env,
		stack,
		hasListener: () => listener != null,
		/** Simulate a hardware back press: pop top entry, then fire popstate. */
		fireBack: () => {
			stack.pop();
			listener?.();
		},
		/** Simulate a popstate landing back on the current (sentinel) entry. */
		firePopNoChange: () => listener?.(),
	};
}

describe('installNavGuard', () => {
	it('arm() pushes a sentinel and registers a popstate listener', () => {
		const f = makeFakeEnv(null);
		const guard = installNavGuard({ onNavInput: vi.fn() }, f.env);
		guard.arm();
		expect(isNavSentinel(f.stack[f.stack.length - 1])).toBe(true);
		expect(f.hasListener()).toBe(true);
	});

	it('arm() is idempotent (no duplicate sentinels)', () => {
		const f = makeFakeEnv(null);
		const guard = installNavGuard({ onNavInput: vi.fn() }, f.env);
		guard.arm();
		guard.arm();
		expect(f.stack.length).toBe(2); // initial + one sentinel
	});

	it('a back press pops the sentinel, re-traps, and pulses the input', () => {
		const onNavInput = vi.fn();
		const f = makeFakeEnv({ page: 'game' });
		const guard = installNavGuard({ onNavInput }, f.env);
		guard.arm();
		f.fireBack();
		expect(onNavInput).toHaveBeenCalledTimes(1);
		// Re-trapped: sentinel is back on top so the page never actually leaves.
		expect(isNavSentinel(f.stack[f.stack.length - 1])).toBe(true);
	});

	it('a popstate that stays on the sentinel does nothing (forward return)', () => {
		const onNavInput = vi.fn();
		const f = makeFakeEnv(null);
		const guard = installNavGuard({ onNavInput }, f.env);
		guard.arm();
		f.firePopNoChange();
		expect(onNavInput).not.toHaveBeenCalled();
	});

	it('disarm() removes listener without calling history.back() or triggering popstate', () => {
		const f = makeFakeEnv({ page: 'game' });
		const guard = installNavGuard({ onNavInput: vi.fn() }, f.env);
		guard.arm();
		const depthBeforeDisarm = f.stack.length;
		guard.disarm();
		expect(f.hasListener()).toBe(false);
		expect(f.stack.length).toBe(depthBeforeDisarm);
		expect(isNavSentinel(f.stack[f.stack.length - 1])).toBe(true);
	});

	it('repeated arm/disarm cycles reuse top-of-stack sentinel without growing history', () => {
		const f = makeFakeEnv({ page: 'game' });
		const guard = installNavGuard({ onNavInput: vi.fn() }, f.env);
		guard.arm();
		guard.disarm();
		guard.arm();
		guard.disarm();
		expect(f.stack.length).toBe(2);
	});

	it('disarm() leaves foreign top-of-stack entry untouched and re-arm pushes new sentinel', () => {
		const f = makeFakeEnv(null);
		const guard = installNavGuard({ onNavInput: vi.fn() }, f.env);
		guard.arm();
		// xCloud stacks its own entry above our sentinel.
		f.env.pushSentinel({ xcloud: 'route' });
		const depth = f.stack.length;
		guard.disarm();
		expect(f.stack.length).toBe(depth);
		guard.arm();
		expect(f.stack.length).toBe(depth + 1);
		expect(isNavSentinel(f.stack[f.stack.length - 1])).toBe(true);
	});

	it('disarmed guard ignores stray popstates', () => {
		const onNavInput = vi.fn();
		const f = makeFakeEnv(null);
		const guard = installNavGuard({ onNavInput }, f.env);
		guard.arm();
		guard.disarm();
		f.firePopNoChange();
		expect(onNavInput).not.toHaveBeenCalled();
	});

	it('reports back/forward direction from session-history indexes when available', () => {
		const onNavInput = vi.fn();
		let index = 5;
		const f = makeFakeEnv({ page: 'game' });
		const guard = installNavGuard(
			{ onNavInput },
			{
				...f.env,
				pushSentinel: (s) => {
					f.stack.push(s);
					index += 1;
				},
				getIndex: () => index,
			},
		);
		guard.arm();
		index -= 1;
		f.fireBack();
		expect(onNavInput).toHaveBeenLastCalledWith('back');
		index += 2;
		f.firePopNoChange();
		// Same-sentinel pops are ignored; a forward traversal off a foreign entry maps to forward.
		f.stack.push({ page: 'foreign' });
		f.firePopNoChange();
		expect(onNavInput).toHaveBeenLastCalledWith('forward');
	});
});

describe('navButtonForDirection (Mouse3 + Mouse4 fallback)', () => {
	const only = (ids: string[]) => (id: string) => ids.includes(id);
	it('maps back to Mouse3 and forward to Mouse4 when active', () => {
		expect(navButtonForDirection('back', only(['Mouse3', 'Mouse4']))).toBe('Mouse3');
		expect(navButtonForDirection('forward', only(['Mouse3', 'Mouse4']))).toBe('Mouse4');
		expect(navButtonForDirection('forward', only(['Mouse3']))).toBeNull();
	});

	it('falls back to whichever nav button is active when direction is unknown', () => {
		expect(navButtonForDirection('unknown', only(['Mouse3', 'Mouse4']))).toBe('Mouse3');
		expect(navButtonForDirection('unknown', only(['Mouse4']))).toBe('Mouse4');
		expect(navButtonForDirection('unknown', only([]))).toBeNull();
	});
});
