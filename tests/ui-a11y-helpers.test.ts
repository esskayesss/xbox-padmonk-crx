import { describe, expect, it, vi } from 'vitest';
import {
	deepActiveElement,
	returnFocus,
	shouldReturnFocus,
	type FocusableLike,
} from '../src/ui/binds-overlay/focus-return';
import { supportsKeyboardLock, supportsRightControlUnlock } from '../src/shared/keyboard-layout';
import { hudHintMode, hudStatusKey } from '../src/ui/hud/hud-status';

type FakeEl = Element & FocusableLike & { focus: ReturnType<typeof vi.fn> };

function fakeEl(opts: { connected?: boolean; shadowActive?: Element | null } = {}): FakeEl {
	return {
		isConnected: opts.connected ?? true,
		focus: vi.fn(),
		shadowRoot: opts.shadowActive === undefined ? null : { activeElement: opts.shadowActive },
	} as unknown as FakeEl;
}

function fakePanel(...inside: Element[]) {
	return { contains: (other: Node | null) => inside.includes(other as unknown as Element) };
}

function fakeDoc(activeElement: Element | null) {
	return { activeElement, body: fakeEl(), documentElement: fakeEl() };
}

describe('focus-return', () => {
	it('deepActiveElement descends through open shadow roots', () => {
		const inner = fakeEl();
		const middle = fakeEl({ shadowActive: inner });
		const host = fakeEl({ shadowActive: middle });
		expect(deepActiveElement({ activeElement: host })).toBe(inner);
		const emptyHost = fakeEl({ shadowActive: null });
		expect(deepActiveElement({ activeElement: emptyHost })).toBe(emptyHost);
		expect(deepActiveElement({ activeElement: null })).toBeNull();
	});

	it('returns focus when focus was dropped to body, sits in the panel, or on the overlay host', () => {
		const panelChild = fakeEl();
		const overlayHost = fakeEl();
		const panel = fakePanel(panelChild);

		const dropped = fakeDoc(null);
		expect(shouldReturnFocus(dropped, panel, overlayHost)).toBe(true);
		const onBody = fakeDoc(null);
		(onBody as { activeElement: Element | null }).activeElement = onBody.body;
		expect(shouldReturnFocus(onBody, panel, overlayHost)).toBe(true);
		expect(shouldReturnFocus(fakeDoc(panelChild), panel, overlayHost)).toBe(true);
		expect(shouldReturnFocus(fakeDoc(overlayHost), panel, overlayHost)).toBe(true);
	});

	it('leaves focus alone when something outside the overlay already took it', () => {
		const elsewhere = fakeEl();
		const previous = fakeEl();
		expect(shouldReturnFocus(fakeDoc(elsewhere), fakePanel(), fakeEl())).toBe(false);
		expect(returnFocus(previous, fakeDoc(elsewhere), fakePanel(), null)).toBe(false);
		expect(previous.focus).not.toHaveBeenCalled();
	});

	it('restores focus to the previous element without scrolling, only while connected', () => {
		const previous = fakeEl();
		expect(returnFocus(previous, fakeDoc(null), fakePanel(), null)).toBe(true);
		expect(previous.focus).toHaveBeenCalledWith({ preventScroll: true });

		const detached = fakeEl({ connected: false });
		expect(returnFocus(detached, fakeDoc(null), fakePanel(), null)).toBe(false);
		expect(detached.focus).not.toHaveBeenCalled();

		expect(returnFocus(null, fakeDoc(null), fakePanel(), null)).toBe(false);
	});

	it('swallows focus() throwing', () => {
		const previous = fakeEl();
		previous.focus.mockImplementation(() => {
			throw new Error('nope');
		});
		expect(returnFocus(previous, fakeDoc(null), fakePanel(), null)).toBe(false);
	});
});

describe('hudStatusKey & hudHintMode', () => {
	it('surfaces the native-pad pause over ON/OFF', () => {
		expect(hudStatusKey(true, true)).toBe('hud_paused_native');
		expect(hudStatusKey(false, true)).toBe('hud_paused_native');
		expect(hudStatusKey(true, false)).toBe('hud_on');
		expect(hudStatusKey(false, false)).toBe('hud_off');
	});

	it('selects release vs click-lock vs paused vs none cleanly', () => {
		expect(hudHintMode(true, true, true, true)).toBe('paused');
		expect(hudHintMode(false, true, false, true)).toBe('paused');
		expect(hudHintMode(true, false, true, true)).toBe('release');
		expect(hudHintMode(true, false, false, true)).toBe('click-lock');
		expect(hudHintMode(true, false, false, false)).toBe('none');
		expect(hudHintMode(false, false, false, true)).toBe('none');
	});
});

describe('supportsKeyboardLock', () => {
	it('returns true only when navigator.keyboard.lock is a callable function', () => {
		expect(supportsKeyboardLock({ keyboard: { lock: async () => {} } })).toBe(true);
		expect(supportsKeyboardLock({})).toBe(false);
		expect(supportsKeyboardLock({ keyboard: {} })).toBe(false);
		expect(supportsKeyboardLock({ keyboard: { lock: 'nope' } })).toBe(false);
		expect(supportsKeyboardLock(undefined)).toBe(false);
		const throwing = Object.defineProperty({}, 'keyboard', {
			get() {
				throw new Error('blocked');
			},
		});
		expect(supportsKeyboardLock(throwing)).toBe(false);
	});
});

describe('supportsRightControlUnlock', () => {
	it('returns false on macOS and true on Windows/Linux/unknown', () => {
		expect(supportsRightControlUnlock({ userAgentData: { platform: 'macOS' } })).toBe(false);
		expect(supportsRightControlUnlock({ platform: 'MacIntel' })).toBe(false);
		expect(supportsRightControlUnlock({ userAgentData: { platform: 'Windows' } })).toBe(true);
		expect(supportsRightControlUnlock({ platform: 'Linux x86_64' })).toBe(true);
		expect(supportsRightControlUnlock({})).toBe(true);
	});
});
