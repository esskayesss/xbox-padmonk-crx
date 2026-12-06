import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUTTON, GAMEPAD_ID } from '../src/core/constants';

type Listener = (event: unknown) => void;

describe('MAIN-world inject.ts entrypoint', () => {
	const savedGlobals = new Map<string, PropertyDescriptor | undefined>();

	function setGlobal(name: string, descriptor: PropertyDescriptor): void {
		if (!savedGlobals.has(name)) {
			savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		}
		Object.defineProperty(globalThis, name, { ...descriptor, configurable: true });
	}

	function setupBrowserGlobals() {
		const winListeners = new Map<string, Set<Listener>>();
		const docListeners = new Map<string, Set<Listener>>();
		const posted: unknown[] = [];
		const dispatched: Array<{ type: string; gamepad?: Gamepad }> = [];
		const nativeGetGamepads = vi.fn(() => [null, null, null, null] as (Gamepad | null)[]);
		const nav: {
			getGamepads?: () => (Gamepad | null)[];
			webkitGetGamepads?: () => (Gamepad | null)[];
		} = {
			getGamepads: nativeGetGamepads,
		};

		const add = (map: Map<string, Set<Listener>>, type: string, fn: Listener) => {
			let set = map.get(type);
			if (!set) {
				set = new Set();
				map.set(type, set);
			}
			set.add(fn);
		};
		const remove = (map: Map<string, Set<Listener>>, type: string, fn: Listener) => {
			map.get(type)?.delete(fn);
		};
		const emit = (map: Map<string, Set<Listener>>, type: string, event: unknown) => {
			for (const fn of [...(map.get(type) ?? [])]) fn(event);
		};

		const doc = {
			pointerLockElement: null as Element | null,
			fullscreenElement: null as Element | null,
			visibilityState: 'visible',
			documentElement: { requestPointerLock: vi.fn(() => Promise.resolve()) },
			addEventListener: (type: string, fn: Listener) => add(docListeners, type, fn),
			removeEventListener: (type: string, fn: Listener) => remove(docListeners, type, fn),
			querySelectorAll: () => [],
			exitPointerLock: vi.fn(),
		};

		const win = globalThis as unknown as Record<string, unknown>;
		setGlobal('window', { value: win, writable: true, enumerable: true });
		setGlobal('document', { value: doc, writable: true, enumerable: true });
		setGlobal('navigator', { value: nav, writable: true, enumerable: true });
		setGlobal('history', {
			value: { state: null, pushState: vi.fn(), replaceState: vi.fn(), back: vi.fn() },
			writable: true,
			enumerable: true,
		});
		setGlobal('location', {
			value: { href: 'https://hardwaretester.com/gamepad', pathname: '/gamepad' },
			writable: true,
			enumerable: true,
		});
		setGlobal('Event', {
			value: class {
				type: string;
				constructor(type: string) {
					this.type = type;
				}
			},
			writable: true,
		});
		setGlobal('GamepadEvent', {
			value: class {
				type: string;
				gamepad: Gamepad;
				constructor(type: string, init: { gamepad: Gamepad }) {
					this.type = type;
					this.gamepad = init.gamepad;
				}
			},
			writable: true,
		});

		let rafSeq = 0;
		setGlobal('requestAnimationFrame', {
			value: vi.fn(() => ++rafSeq),
			writable: true,
		});
		setGlobal('cancelAnimationFrame', {
			value: vi.fn(),
			writable: true,
		});
		setGlobal('postMessage', {
			value: (data: unknown) => posted.push(data),
			writable: true,
		});
		setGlobal('addEventListener', {
			value: (type: string, fn: Listener) => add(winListeners, type, fn),
			writable: true,
		});
		setGlobal('removeEventListener', {
			value: (type: string, fn: Listener) => remove(winListeners, type, fn),
			writable: true,
		});
		setGlobal('dispatchEvent', {
			value: (event: { type: string; gamepad?: Gamepad }) => {
				dispatched.push(event);
				return true;
			},
			writable: true,
		});

		return {
			nav,
			nativeGetGamepads,
			posted,
			dispatched,
			emitWin: (type: string, event: unknown) => emit(winListeners, type, event),
		};
	}

	beforeEach(() => {
		vi.resetModules();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		delete (globalThis as { __padmonkInstalled?: boolean }).__padmonkInstalled;
		for (const [name, desc] of savedGlobals) {
			if (desc) Object.defineProperty(globalThis, name, desc);
			else delete (globalThis as Record<string, unknown>)[name];
		}
		savedGlobals.clear();
		vi.resetModules();
	});

	it('initializes without TDZ errors, connects virtual pad on config, maps input, and restores navigator on teardown', async () => {
		const env = setupBrowserGlobals();

		await import('../src/content/inject');

		expect((globalThis as { __padmonkInstalled?: boolean }).__padmonkInstalled).toBe(true);
		expect(env.nav.getGamepads).not.toBe(env.nativeGetGamepads);

		const readyEnvelope = env.posted.find(
			(item) =>
				typeof item === 'object' &&
				item !== null &&
				(item as { __padmonk?: unknown; message?: { kind?: unknown } }).__padmonk === 'from-main' &&
				(item as { message?: { kind?: unknown } }).message?.kind === 'ready',
		) as { message: { channel: string } } | undefined;
		expect(readyEnvelope?.message.channel).toBeTruthy();

		// Inert before config arrives.
		expect(env.nav.getGamepads?.().every((pad) => pad === null)).toBe(true);

		env.emitWin('message', {
			source: globalThis,
			data: {
				__padmonk: 'to-main',
				message: { kind: 'config', config: { enabled: true }, enableAnyway: false },
			},
		});

		const connectedPads = env.nav.getGamepads?.().filter((pad) => pad !== null) ?? [];
		expect(connectedPads).toHaveLength(1);
		expect(connectedPads[0]?.id).toBe(GAMEPAD_ID);
		expect(connectedPads[0]?.connected).toBe(true);
		expect(connectedPads[0]?.index).toBe(0);
		expect(
			env.posted.some(
				(item) =>
					(
						item as {
							__padmonk?: unknown;
							message?: {
								kind?: unknown;
								status?: { effectiveEnabled?: boolean; padConnected?: boolean };
							};
						}
					)?.message?.kind === 'status' &&
					(
						item as {
							message?: { status?: { effectiveEnabled?: boolean; padConnected?: boolean } };
						}
					).message?.status?.effectiveEnabled === true &&
					(
						item as {
							message?: { status?: { effectiveEnabled?: boolean; padConnected?: boolean } };
						}
					).message?.status?.padConnected === true,
			),
		).toBe(true);

		// Trusted keyboard input drives the virtual pad buttons immediately.
		const target = { tagName: 'CANVAS' };
		env.emitWin('keydown', {
			isTrusted: true,
			code: 'Space',
			repeat: false,
			ctrlKey: false,
			altKey: false,
			shiftKey: false,
			metaKey: false,
			target,
			composedPath: () => [target],
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
			stopImmediatePropagation: vi.fn(),
		});
		expect(env.nav.getGamepads?.()[0]?.buttons[BUTTON.A]?.pressed).toBe(true);

		env.emitWin('keyup', {
			isTrusted: true,
			code: 'Space',
			repeat: false,
			ctrlKey: false,
			altKey: false,
			shiftKey: false,
			metaKey: false,
			target,
			composedPath: () => [target],
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
			stopImmediatePropagation: vi.fn(),
		});
		expect(env.nav.getGamepads?.()[0]?.buttons[BUTTON.A]?.pressed).toBe(false);

		// Teardown disconnects the pad and restores original navigator descriptors.
		env.emitWin('message', {
			source: globalThis,
			data: { __padmonk: 'to-main', message: { kind: 'teardown' } },
		});
		expect((globalThis as { __padmonkInstalled?: boolean }).__padmonkInstalled).toBeUndefined();
		expect(env.nav.getGamepads).toBe(env.nativeGetGamepads);
		expect(env.dispatched.map((e) => e.type)).toEqual(['gamepadconnected', 'gamepaddisconnected']);
	});
});
