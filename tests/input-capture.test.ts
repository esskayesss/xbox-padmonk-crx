import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/core/config';
import type { Config } from '../src/core/types';
import {
	createEventDeduper,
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
	let overlayOpen: boolean;
	let uiEvent: boolean;
	let blockingDialog: boolean;
	let editableTarget: boolean;
	let interactiveTarget: boolean;
	let applied: Array<[string, boolean]>;
	let schedulePointerLock: ReturnType<typeof vi.fn>;
	let cancelPendingPointerLock: ReturnType<typeof vi.fn>;
	let onPointerLockError: ReturnType<typeof vi.fn>;
	let onToggleComboSpy: ReturnType<typeof vi.fn>;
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
		overlayOpen = false;
		uiEvent = false;
		blockingDialog = false;
		editableTarget = false;
		interactiveTarget = false;
		applied = [];
		schedulePointerLock = vi.fn();
		cancelPendingPointerLock = vi.fn();
		onPointerLockError = vi.fn();
		onToggleComboSpy = vi.fn();
		clearInputsSpy = vi.fn();
		isEditableTargetSpy = vi.fn(() => editableTarget);
		hasBlockingDialogSpy = vi.fn(() => blockingDialog);

		const ctrl: CaptureController = {
			getConfig: () => cfg,
			isBound: (id) => Boolean(cfg.bindings[id]),
			apply: (id, down) => applied.push([id, down]),
			onToggleCombo: onToggleComboSpy as unknown as () => void,
			onHelpCombo: vi.fn(),
			onEscape: () => {
				if (!overlayOpen) return false;
				overlayOpen = false;
				return true;
			},
			isUiEvent: () => uiEvent,
			isEditableTarget: isEditableTargetSpy as unknown as () => boolean,
			hasBlockingDialog: hasBlockingDialogSpy as unknown as () => boolean,
			isInteractiveClickTarget: () => interactiveTarget,
			schedulePointerLock: schedulePointerLock as unknown as () => void,
			cancelPendingPointerLock: cancelPendingPointerLock as unknown as () => void,
			onPointerLockError: onPointerLockError as unknown as () => void,
			addMouseDelta: vi.fn(),
			clearInputs: clearInputsSpy as unknown as () => void,
			onPointerLockChange: vi.fn(),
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

	it('swallows Escape (and its keyup) only when closing Padmonk overlay', () => {
		const pass = dom.dispatchWindow('keydown', { code: 'Escape', repeat: false });
		expect(pass.defaultPrevented).toBe(false);

		overlayOpen = true;
		const consumed = dom.dispatchWindow('keydown', { code: 'Escape', repeat: false });
		expect(consumed.defaultPrevented).toBe(true);
		expect(overlayOpen).toBe(false);

		const consumedUp = dom.dispatchWindow('keyup', { code: 'Escape' });
		expect(consumedUp.defaultPrevented).toBe(true);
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

	it('still handles toggleCombo while focus is inside Padmonk UI, while skipping gameplay keys', () => {
		uiEvent = true;
		const toggleDown = dom.dispatchWindow('keydown', { code: 'F8', repeat: false });
		expect(toggleDown.defaultPrevented).toBe(true);
		expect(onToggleComboSpy).toHaveBeenCalledOnce();

		const moveDown = dom.dispatchWindow('keydown', { code: 'KeyW', repeat: false });
		expect(moveDown.defaultPrevented).toBe(false);
		expect(applied).toEqual([]);
	});

	it('yields unlocked wheel events when over editable targets', () => {
		editableTarget = true;
		const w = dom.dispatchWindow('wheel', { deltaY: -100 });
		expect(w.defaultPrevented).toBe(false);
		expect(applied).toEqual([]);
	});
});
