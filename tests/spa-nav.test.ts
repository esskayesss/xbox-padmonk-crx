import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchSpaNavigation, type SpaNavTarget } from '../src/content/spa-nav';

type Listener = () => void;

function createFakeTarget(withNavigationApi: boolean): {
	target: SpaNavTarget;
	setUrl(nextHref: string): void;
	emit(event: 'currententrychange' | 'popstate' | 'hashchange'): void;
	listenerCounts(): Record<'currententrychange' | 'popstate' | 'hashchange', number>;
} {
	const listeners = {
		currententrychange: new Set<Listener>(),
		popstate: new Set<Listener>(),
		hashchange: new Set<Listener>(),
	};
	const location = { href: 'https://play.xbox.com/', pathname: '/' };
	const target: SpaNavTarget = {
		location,
		...(withNavigationApi
			? {
					navigation: {
						addEventListener(type, listener) {
							listeners[type].add(listener);
						},
						removeEventListener(type, listener) {
							listeners[type].delete(listener);
						},
					},
				}
			: {}),
		addEventListener(type, listener) {
			listeners[type].add(listener);
		},
		removeEventListener(type, listener) {
			listeners[type].delete(listener);
		},
	};
	return {
		target,
		setUrl(nextHref: string) {
			const parsed = new URL(nextHref);
			location.href = parsed.href;
			location.pathname = parsed.pathname;
		},
		emit(event) {
			for (const listener of [...listeners[event]]) listener();
		},
		listenerCounts() {
			return {
				currententrychange: listeners.currententrychange.size,
				popstate: listeners.popstate.size,
				hashchange: listeners.hashchange.size,
			};
		},
	};
}

describe('watchSpaNavigation', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('reacts immediately on currententrychange without starting a poll interval when Navigation API exists', () => {
		const fake = createFakeTarget(true);
		const onChange = vi.fn();
		const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

		const stop = watchSpaNavigation(onChange, {
			target: fake.target,
			getKey: (t) => t.location.pathname,
		});

		expect(setIntervalSpy).not.toHaveBeenCalled();
		expect(fake.listenerCounts()).toEqual({
			currententrychange: 1,
			popstate: 1,
			hashchange: 1,
		});

		fake.setUrl('https://play.xbox.com/stream/9N872NBW5XG5/halo');
		fake.emit('currententrychange');
		// Duplicate popstate for the same transition is deduplicated.
		fake.emit('popstate');

		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenCalledWith('/stream/9N872NBW5XG5/halo', '/');

		// Query-only change does not fire when key is pathname.
		fake.setUrl('https://play.xbox.com/stream/9N872NBW5XG5/halo?foo=1');
		fake.emit('currententrychange');
		expect(onChange).toHaveBeenCalledTimes(1);

		stop();
		expect(fake.listenerCounts()).toEqual({
			currententrychange: 0,
			popstate: 0,
			hashchange: 0,
		});
		fake.setUrl('https://play.xbox.com/');
		fake.emit('currententrychange');
		expect(onChange).toHaveBeenCalledTimes(1);

		setIntervalSpy.mockRestore();
	});

	it('reacts to hashchange/popstate immediately and falls back to polling only when Navigation API is absent', () => {
		const fake = createFakeTarget(false);
		const onChange = vi.fn();
		const stop = watchSpaNavigation(onChange, {
			target: fake.target,
			fallbackIntervalMs: 1000,
		});

		fake.setUrl('https://play.xbox.com/#section');
		fake.emit('hashchange');
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenLastCalledWith(
			'https://play.xbox.com/#section',
			'https://play.xbox.com/',
		);

		fake.setUrl('https://play.xbox.com/products/9N872NBW5XG5/halo');
		vi.advanceTimersByTime(1000);
		expect(onChange).toHaveBeenCalledTimes(2);
		expect(onChange).toHaveBeenLastCalledWith(
			'https://play.xbox.com/products/9N872NBW5XG5/halo',
			'https://play.xbox.com/#section',
		);

		stop();
		fake.setUrl('https://play.xbox.com/stream/9N872NBW5XG5/halo');
		vi.advanceTimersByTime(2000);
		fake.emit('popstate');
		expect(onChange).toHaveBeenCalledTimes(2);
	});
});
