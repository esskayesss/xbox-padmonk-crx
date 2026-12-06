import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import type { Combo, Config } from '../src/core/types';
import {
	createEventDeduper,
	acceptMouseDelta,
	createInputEventCoordinator,
	installInputCapture,
	isTrustedHardwareEvent,
	type CaptureController,
} from '../src/content/input-capture';

type ListenerEntry = { fn: EventListener; capture: boolean };

function createFakeDom() {
	const winListeners = new Map<string, ListenerEntry[]>();
	const docListeners = new Map<string, ListenerEntry[]>();

	function addTo(
		map: Map<string, ListenerEntry[]>,
		type: string,
		fn: EventListener,
		opts?: unknown,
	) {
		const capture =
			typeof opts === 'boolean' ? opts : Boolean((opts as { capture?: boolean })?.capture);
		const list = map.get(type) ?? [];
		list.push({ fn, capture });
		map.set(type, list);
	}
	function removeFrom(
		map: Map<string, ListenerEntry[]>,
		type: string,
		fn: EventListener,
		opts?: unknown,
	) {
		const capture =
			typeof opts === 'boolean' ? opts : Boolean((opts as { capture?: boolean })?.capture);
		const list = map.get(type) ?? [];
		map.set(
			type,
			list.filter((e) => !(e.fn === fn && e.capture === capture)),
		);
	}

	const win = {
		addEventListener: (t: string, fn: EventListener, opts?: unknown) =>
			addTo(winListeners, t, fn, opts),
		removeEventListener: (t: string, fn: EventListener, opts?: unknown) =>
			removeFrom(winListeners, t, fn, opts),
	};
	const doc = {
		pointerLockElement: null as Element | null,
		visibilityState: 'visible',
		addEventListener: (t: string, fn: EventListener, opts?: unknown) =>
			addTo(docListeners, t, fn, opts),
		removeEventListener: (t: string, fn: EventListener, opts?: unknown) =>
			removeFrom(docListeners, t, fn, opts),
	};

	function makeEvent<T extends Record<string, unknown>>(props: T) {
		let defaultPrevented = false;
		let stopped = false;
		let immediateStopped = false;
		return {
			...props,
			isTrusted: props.isTrusted ?? true,
			preventDefault: () => {
				defaultPrevented = true;
			},
			stopPropagation: () => {
				stopped = true;
			},
			stopImmediatePropagation: () => {
				immediateStopped = true;
			},
			get defaultPrevented() {
				return defaultPrevented;
			},
			get stopped() {
				return stopped;
			},
			get immediateStopped() {
				return immediateStopped;
			},
		};
	}

	function dispatch(map: Map<string, ListenerEntry[]>, type: string, ev: unknown) {
		for (const entry of map.get(type) ?? []) {
			entry.fn(ev as Event);
		}
		return ev as ReturnType<typeof makeEvent>;
	}

	return {
		win,
		doc,
		makeEvent,
		dispatchWindow: (type: string, props: Record<string, unknown>) =>
			dispatch(winListeners, type, makeEvent(props)),
		dispatchDocument: (type: string, props: Record<string, unknown> = {}) =>
			dispatch(docListeners, type, makeEvent(props)),
	};
}

describe('input capture event gates', () => {
	it('rejects synthetic hardware events before input state handling', () => {
		expect(isTrustedHardwareEvent({ isTrusted: false })).toBe(false);
		expect(isTrustedHardwareEvent({ isTrusted: true })).toBe(true);
	});

	it('claims same DOM event once across window/document/html/body capture listeners', () => {
		const claim = createEventDeduper();
		const release = {} as Event;
		expect(claim(release)).toBe(true); // window
		expect(claim(release)).toBe(false); // document
		expect(claim(release)).toBe(false); // html
		expect(claim(release)).toBe(false); // body
		expect(claim({} as Event)).toBe(true);
	});

	it('runs trusted key, mouse, wheel, and release handlers once via production coordinator', () => {
		const coordinator = createInputEventCoordinator();
		const handled: string[] = [];
		const route = (name: string, event: Event) =>
			coordinator.handle(event, () => handled.push(name));

		expect(route('keydown', { isTrusted: true } as Event)).toBe(true);
		expect(route('mousedown', { isTrusted: true } as Event)).toBe(true);
		expect(route('wheel', { isTrusted: true } as Event)).toBe(true);
		const keyup = { isTrusted: true } as Event;
		expect(route('keyup', keyup)).toBe(true);
		expect(route('duplicate-keyup', keyup)).toBe(false);
		expect(route('synthetic-mouseup', { isTrusted: false } as Event)).toBe(false);
		expect(handled).toEqual(['keydown', 'mousedown', 'wheel', 'keyup']);
	});
});

describe('installInputCapture surface yield & pointer-lock behavior', () => {
	const origWindow = globalThis.window;
	const origDocument = globalThis.document;

	let dom: ReturnType<typeof createFakeDom>;
	let cfg: Config;
	let yielding: boolean;
	let mouseDeltas: Array<[number, number]>;
	let uiEvent: boolean;
	let blockingDialog: boolean;
	let editableTarget: boolean;
	let interactiveTarget: boolean;
	let escapeWhileLockedResult: 'released' | 'defer-keyup' | false;
	let unlockCombo: Combo | undefined;
	let onEscapeWhileLockedSpy: ReturnType<typeof vi.fn>;
	let onEscapeKeyUpSpy: ReturnType<typeof vi.fn>;
	let applied: Array<[string, boolean]>;
	let schedulePointerLock: ReturnType<typeof vi.fn>;
	let cancelPendingPointerLock: ReturnType<typeof vi.fn>;
	let onPointerLockError: ReturnType<typeof vi.fn>;
	let clearInputsSpy: ReturnType<typeof vi.fn>;
	let isEditableTargetSpy: ReturnType<typeof vi.fn>;
	let hasBlockingDialogSpy: ReturnType<typeof vi.fn>;
	let uninstall: (() => void) | undefined;

	beforeEach(() => {
		vi.useFakeTimers();
		dom = createFakeDom();
		(globalThis as unknown as { window: unknown }).window = dom.win;
		(globalThis as unknown as { document: unknown }).document = dom.doc;

		cfg = {
			...DEFAULT_CONFIG,
			enabled: true,
			lockPointerOnClick: true,
			bindings: { ...DEFAULT_CONFIG.bindings, WheelUp: { t: 'b', i: 4 } },
		};
		yielding = false;
		mouseDeltas = [];
		uiEvent = false;
		blockingDialog = false;
		editableTarget = false;
		interactiveTarget = false;
		escapeWhileLockedResult = false;
		unlockCombo = undefined;
		onEscapeWhileLockedSpy = vi.fn(() => escapeWhileLockedResult);
		onEscapeKeyUpSpy = vi.fn();
		applied = [];
		schedulePointerLock = vi.fn();
		cancelPendingPointerLock = vi.fn();
		onPointerLockError = vi.fn();
		clearInputsSpy = vi.fn();
		isEditableTargetSpy = vi.fn(() => editableTarget);
		hasBlockingDialogSpy = vi.fn(() => blockingDialog);

		const ctrl: CaptureController = {
			getConfig: () => cfg,
			isBound: (id) => Boolean(cfg.bindings[id]),
			apply: (id, down) => applied.push([id, down]),
			isYieldingToSite: () => yielding,
			isUiEvent: () => uiEvent,
			isEditableTarget: isEditableTargetSpy as unknown as () => boolean,
			hasBlockingDialog: hasBlockingDialogSpy as unknown as () => boolean,
			isInteractiveClickTarget: () => interactiveTarget,
			schedulePointerLock: schedulePointerLock as unknown as () => void,
			cancelPendingPointerLock: cancelPendingPointerLock as unknown as () => void,
			onPointerLockError: onPointerLockError as unknown as () => void,
			addMouseDelta: (dx, dy) => mouseDeltas.push([dx, dy]),
			clearInputs: clearInputsSpy as unknown as () => void,
			onPointerLockChange: vi.fn(),
			getUnlockCombo: () =>
				unlockCombo ?? { code: 'Escape', ctrl: false, alt: false, shift: false, meta: false },
			onEscapeWhileLocked: onEscapeWhileLockedSpy as unknown as () =>
				| 'released'
				| 'defer-keyup'
				| false,
			onEscapeKeyUp: onEscapeKeyUpSpy as unknown as () => void,
		};
		uninstall = installInputCapture(ctrl);
	});

	afterEach(() => {
		uninstall?.();
		vi.useRealTimers();
		(globalThis as unknown as { window: unknown }).window = origWindow;
		(globalThis as unknown as { document: unknown }).document = origDocument;
	});

	it('passes unlocked Mouse0 click through intact and schedules lock on mouseup', () => {
		const down = dom.dispatchWindow('mousedown', { button: 0 });
		expect(down.defaultPrevented).toBe(false);
		expect(down.stopped).toBe(false);
		expect(applied).toEqual([]);
		expect(schedulePointerLock).not.toHaveBeenCalled();

		const up = dom.dispatchWindow('mouseup', { button: 0 });
		expect(up.defaultPrevented).toBe(false);
		expect(up.stopped).toBe(false);
		expect(applied).toEqual([['Mouse0', false]]);
		expect(schedulePointerLock).toHaveBeenCalledOnce();
	});

	it('applies and swallows Mouse0 when pointer is locked', () => {
		dom.doc.pointerLockElement = {} as Element;
		dom.dispatchDocument('pointerlockchange');

		const down = dom.dispatchWindow('mousedown', { button: 0 });
		expect(down.defaultPrevented).toBe(true);
		expect(down.stopped).toBe(true);
		expect(applied).toEqual([['Mouse0', true]]);

		const up = dom.dispatchWindow('mouseup', { button: 0 });
		expect(up.defaultPrevented).toBe(true);
		expect(applied).toEqual([
			['Mouse0', true],
			['Mouse0', false],
		]);
	});

	it('yields unlocked clicks and keyboard binds when a blocking page dialog is visible', () => {
		blockingDialog = true;

		const down = dom.dispatchWindow('mousedown', { button: 0 });
		const up = dom.dispatchWindow('mouseup', { button: 0 });
		const key = dom.dispatchWindow('keydown', { code: 'KeyW', repeat: false });

		expect(down.defaultPrevented).toBe(false);
		expect(up.defaultPrevented).toBe(false);
		expect(key.defaultPrevented).toBe(false);
		expect(schedulePointerLock).not.toHaveBeenCalled();
		expect(applied).toEqual([['Mouse0', false]]);
	});

	it('yields unlocked clicks on interactive page controls without scheduling pointer lock', () => {
		interactiveTarget = true;

		const down = dom.dispatchWindow('mousedown', { button: 0 });
		const up = dom.dispatchWindow('mouseup', { button: 0 });

		expect(down.defaultPrevented).toBe(false);
		expect(up.defaultPrevented).toBe(false);
		expect(schedulePointerLock).not.toHaveBeenCalled();
	});

	it('does not swallow mapped keys when typing in editable targets, but still releases on keyup', () => {
		editableTarget = true;

		const key = dom.dispatchWindow('keydown', { code: 'KeyW', repeat: false });
		expect(key.defaultPrevented).toBe(false);
		expect(applied).toEqual([]);

		const up = dom.dispatchWindow('keyup', { code: 'KeyW' });
		expect(up.defaultPrevented).toBe(false);
		expect(applied).toEqual([['KeyW', false]]);
	});

	it('lets matching mouseup pass through if site locks pointer between mousedown and mouseup', () => {
		const down = dom.dispatchWindow('mousedown', { button: 0 });
		expect(down.defaultPrevented).toBe(false);
		expect(applied).toEqual([]);

		// Site locks pointer during mousedown/pointerdown before mouseup arrives
		dom.doc.pointerLockElement = {} as Element;
		dom.dispatchDocument('pointerlockchange');

		const up = dom.dispatchWindow('mouseup', { button: 0 });
		expect(up.defaultPrevented).toBe(false);
		expect(up.stopped).toBe(false);
		expect(schedulePointerLock).not.toHaveBeenCalled();

		// Subsequent locked clicks bind and swallow normally
		const nextDown = dom.dispatchWindow('mousedown', { button: 0 });
		expect(nextDown.defaultPrevented).toBe(true);
		expect(applied).toEqual([
			['Mouse0', false],
			['Mouse0', true],
		]);
	});

	it('ignores horizontal wheel events and emits discrete pulses for rapid WheelUp ticks', () => {
		const horiz = dom.dispatchWindow('wheel', { deltaY: 0, deltaX: 50 });
		expect(horiz.defaultPrevented).toBe(false);
		expect(applied).toEqual([]);

		const up1 = dom.dispatchWindow('wheel', { deltaY: -100 });
		expect(up1.defaultPrevented).toBe(true);
		expect(applied).toEqual([['WheelUp', true]]);

		// Second rapid tick within 20ms queues a second discrete pulse
		vi.advanceTimersByTime(20);
		const up2 = dom.dispatchWindow('wheel', { deltaY: -100 });
		expect(up2.defaultPrevented).toBe(true);
		expect(applied).toEqual([['WheelUp', true]]);

		// At 40ms first pulse releases
		vi.advanceTimersByTime(20);
		expect(applied).toEqual([
			['WheelUp', true],
			['WheelUp', false],
		]);

		// After 30ms gap (t=70ms), second discrete pulse presses
		vi.advanceTimersByTime(29);
		expect(applied).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(applied).toEqual([
			['WheelUp', true],
			['WheelUp', false],
			['WheelUp', true],
		]);

		// After 40ms (t=110ms), second pulse releases
		vi.advanceTimersByTime(40);
		expect(applied).toEqual([
			['WheelUp', true],
			['WheelUp', false],
			['WheelUp', true],
			['WheelUp', false],
		]);
	});

	it('skips DOM editable/dialog scans for unbound keys and unbound wheel directions', () => {
		dom.dispatchWindow('keydown', { code: 'KeyZ', repeat: false });
		dom.dispatchWindow('wheel', { deltaY: 100 }); // WheelDown is unbound

		expect(isEditableTargetSpy).not.toHaveBeenCalled();
		expect(hasBlockingDialogSpy).not.toHaveBeenCalled();
	});

	it('ignores child-element blur events and only resets on true window blur', () => {
		dom.dispatchWindow('mousedown', { button: 0 });
		dom.dispatchWindow('blur', { target: {} });
		expect(clearInputsSpy).not.toHaveBeenCalled();
		expect(cancelPendingPointerLock).not.toHaveBeenCalled();

		const up = dom.dispatchWindow('mouseup', { button: 0 });
		expect(up.defaultPrevented).toBe(false);
		expect(schedulePointerLock).toHaveBeenCalledOnce();

		dom.dispatchWindow('blur', { target: dom.win });
		expect(clearInputsSpy).toHaveBeenCalledOnce();
		expect(cancelPendingPointerLock).toHaveBeenCalledOnce();
	});

	it('lets unlocked Mouse0 pass through even when lockPointerOnClick is false', () => {
		cfg.lockPointerOnClick = false;
		const down = dom.dispatchWindow('mousedown', { button: 0 });
		const up = dom.dispatchWindow('mouseup', { button: 0 });
		expect(down.defaultPrevented).toBe(false);
		expect(up.defaultPrevented).toBe(false);
		expect(schedulePointerLock).not.toHaveBeenCalled();
		expect(applied).toEqual([['Mouse0', false]]);
	});

	it('does not schedule pointer lock when dragging from canvas onto an interactive element', () => {
		const down = dom.dispatchWindow('mousedown', { button: 0 });
		expect(down.defaultPrevented).toBe(false);

		interactiveTarget = true;
		const up = dom.dispatchWindow('mouseup', { button: 0 });
		expect(up.defaultPrevented).toBe(false);
		expect(schedulePointerLock).not.toHaveBeenCalled();
	});

	it('yields unlocked wheel events when over editable targets', () => {
		editableTarget = true;
		const w = dom.dispatchWindow('wheel', { deltaY: -100 });
		expect(w.defaultPrevented).toBe(false);
		expect(applied).toEqual([]);
	});

	it('lets a modified shortcut whose base key is bound reach the ISOLATED bridge untouched', () => {
		cfg = {
			...cfg,
			toggleCombo: { code: 'KeyF', ctrl: false, alt: true, shift: false, meta: false },
			bindings: { ...cfg.bindings, KeyF: { t: 'b', i: 2 } },
		};
		const down = dom.dispatchWindow('keydown', { code: 'KeyF', altKey: true, repeat: false });
		expect(down.defaultPrevented).toBe(false);
		expect(down.immediateStopped).toBe(false);
		expect(applied).toEqual([]);
		const up = dom.dispatchWindow('keyup', { code: 'KeyF', altKey: true });
		expect(up.immediateStopped).toBe(false);

		// The unmodified bound key still drives the pad.
		const plain = dom.dispatchWindow('keydown', { code: 'KeyF', repeat: false });
		expect(plain.defaultPrevented).toBe(true);
		expect(applied).toContainEqual(['KeyF', true]);
	});

	it('never handles toggle/help shortcuts: those belong to the trusted ISOLATED bridge', () => {
		const toggle = dom.dispatchWindow('keydown', { code: 'F8', repeat: false });
		const help = dom.dispatchWindow('keydown', { code: 'F9', shiftKey: true, repeat: false });
		expect(toggle.defaultPrevented).toBe(false);
		expect(help.defaultPrevented).toBe(false);
		expect(applied).toEqual([]);
	});

	it('yields keys, buttons, wheel, and aim to native MNK while the site owns pointer lock', () => {
		dom.doc.pointerLockElement = {} as Element;
		dom.dispatchDocument('pointerlockchange', { timeStamp: 0 });
		yielding = true;

		const key = dom.dispatchWindow('keydown', { code: 'KeyW', repeat: false });
		const click = dom.dispatchWindow('mousedown', { button: 0 });
		const wheel = dom.dispatchWindow('wheel', { deltaY: -100 });
		dom.dispatchWindow('mousemove', { movementX: 5, movementY: 5, timeStamp: 1000 });
		const menu = dom.dispatchWindow('contextmenu', {});
		for (const event of [key, click, wheel, menu]) expect(event.defaultPrevented).toBe(false);
		expect(mouseDeltas).toEqual([]);
		expect(applied).toEqual([]);

		// Releases still clear any held state.
		dom.dispatchWindow('keyup', { code: 'KeyW' });
		expect(applied).toEqual([['KeyW', false]]);
	});

	it('forwards fast flick deltas immediately after lock and drops only non-finite deltas', () => {
		dom.doc.pointerLockElement = {} as Element;
		dom.dispatchDocument('pointerlockchange', { timeStamp: 1000 });
		dom.dispatchWindow('mousemove', { movementX: 900, movementY: 0, timeStamp: 1005 });
		dom.dispatchWindow('mousemove', {
			movementX: Number.POSITIVE_INFINITY,
			movementY: 10,
			timeStamp: 1008,
		});
		dom.dispatchWindow('mousemove', { movementX: 120, movementY: -700, timeStamp: 1010 });
		dom.dispatchWindow('mousemove', { movementX: 12, movementY: -3, timeStamp: 1012 });
		expect(mouseDeltas).toEqual([
			[900, 0],
			[120, -700],
			[12, -3],
		]);
	});

	it('handles Escape while locked for immediate release, keyup-deferred fullscreen release, and site pass-through', () => {
		// Unlocked: does not call onEscapeWhileLocked and passes through.
		escapeWhileLockedResult = 'released';
		const unlocked = dom.dispatchWindow('keydown', { code: 'Escape', repeat: false });
		expect(onEscapeWhileLockedSpy).not.toHaveBeenCalled();
		expect(unlocked.defaultPrevented).toBe(false);

		// Locked & non-fullscreen immediate release: swallows down + up without calling onEscapeKeyUp.
		dom.doc.pointerLockElement = {} as Element;
		dom.dispatchDocument('pointerlockchange');
		const releasedDown = dom.dispatchWindow('keydown', { code: 'Escape', repeat: false });
		expect(onEscapeWhileLockedSpy).toHaveBeenCalledTimes(1);
		expect(releasedDown.defaultPrevented).toBe(true);
		expect(releasedDown.immediateStopped).toBe(true);
		const releasedUp = dom.dispatchWindow('keyup', { code: 'Escape' });
		expect(releasedUp.defaultPrevented).toBe(true);
		expect(onEscapeKeyUpSpy).not.toHaveBeenCalled();

		// Locked & fullscreen deferred release: waits until Escape keyup before calling onEscapeKeyUp.
		escapeWhileLockedResult = 'defer-keyup';
		const deferredDown = dom.dispatchWindow('keydown', { code: 'Escape', repeat: false });
		expect(deferredDown.defaultPrevented).toBe(true);
		expect(onEscapeKeyUpSpy).not.toHaveBeenCalled();
		const deferredUp = dom.dispatchWindow('keyup', { code: 'Escape' });
		expect(deferredUp.defaultPrevented).toBe(true);
		expect(onEscapeKeyUpSpy).toHaveBeenCalledTimes(1);

		// Locked & site-owned (hook returns false): passes Escape through untouched.
		escapeWhileLockedResult = false;
		const siteDown = dom.dispatchWindow('keydown', { code: 'Escape', repeat: false });
		expect(onEscapeWhileLockedSpy).toHaveBeenCalledTimes(3);
		expect(siteDown.defaultPrevented).toBe(false);
		const siteUp = dom.dispatchWindow('keyup', { code: 'Escape' });
		expect(siteUp.defaultPrevented).toBe(false);
		expect(onEscapeKeyUpSpy).toHaveBeenCalledTimes(1);
	});

	it('triggers unlock hook on custom unlockCombo (Shift+F8) and leaves Escape untouched', () => {
		unlockCombo = { code: 'F8', ctrl: false, alt: false, shift: true, meta: false };
		escapeWhileLockedResult = 'released';
		dom.doc.pointerLockElement = {} as Element;
		dom.dispatchDocument('pointerlockchange');

		const esc = dom.dispatchWindow('keydown', { code: 'Escape', repeat: false });
		expect(esc.defaultPrevented).toBe(false);
		expect(onEscapeWhileLockedSpy).not.toHaveBeenCalled();

		const down = dom.dispatchWindow('keydown', { code: 'F8', shiftKey: true, repeat: false });
		expect(onEscapeWhileLockedSpy).toHaveBeenCalledTimes(1);
		expect(down.defaultPrevented).toBe(true);
		expect(down.immediateStopped).toBe(true);

		const up = dom.dispatchWindow('keyup', { code: 'F8', shiftKey: false });
		expect(up.defaultPrevented).toBe(true);
		expect(applied).toEqual([['F8', false]]);
	});
});

describe('acceptMouseDelta', () => {
	it('accepts large finite deltas and rejects NaN / Infinity', () => {
		expect(acceptMouseDelta(Number.NaN, 0)).toBe(false);
		expect(acceptMouseDelta(Number.POSITIVE_INFINITY, 0)).toBe(false);
		expect(acceptMouseDelta(0, Number.NEGATIVE_INFINITY)).toBe(false);
		expect(acceptMouseDelta(900, -700)).toBe(true);
		expect(acceptMouseDelta(10, 10)).toBe(true);
	});
});
