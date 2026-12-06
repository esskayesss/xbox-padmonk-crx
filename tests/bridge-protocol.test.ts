import { describe, expect, it, vi } from 'vitest';
import {
	acceptMainChannel,
	parseFromMain,
	parseToMain,
	wrapFromMain,
	wrapToMain,
	type MainStatus,
} from '../src/content/bridge-protocol';
import {
	handleOverlayEscape,
	installShortcuts,
	type ShortcutTarget,
} from '../src/content/shortcuts';
import { DEFAULT_CONFIG } from '../src/core/config';

const status: MainStatus = {
	effectiveEnabled: true,
	nativeSuppressed: false,
	inNativeEpoch: false,
	overrideActive: false,
	mouseLStickActive: false,
	pointerLocked: false,
	yieldingToSite: false,
	padConnected: true,
};

describe('MAIN ↔ ISOLATED channel', () => {
	it('round-trips every ISOLATED → MAIN message', () => {
		for (const message of [
			{ kind: 'config', config: { enabled: true }, enableAnyway: true },
			{ kind: 'overlay', open: true },
			{ kind: 'release-pointer-lock' },
			{ kind: 'get-diagnostics', requestId: 'diag-1' },
			{ kind: 'teardown' },
		] as const) {
			expect(parseToMain(wrapToMain(message))).toEqual(message);
		}
	});

	it('carries no privileged command vocabulary toward the bridge', () => {
		for (const forged of [
			{ __padmonk: 'set-enabled', enabled: false },
			{ __padmonk: 'open-options' },
			{ __padmonk: 'save-as-default' },
			{ __padmonk: 'set-active-profile', profileId: 'p1' },
			wrapFromMain({ kind: 'ready', channel: 'c' }) as Record<string, unknown>,
		]) {
			expect(parseToMain(forged)).toBeNull();
		}
		const message = wrapFromMain({ kind: 'status', channel: 'c', status }) as {
			message: Record<string, unknown>;
		};
		message.message.kind = 'set-enabled';
		expect(parseFromMain(message)).toBeNull();
	});

	it('validates MAIN status strictly and drops unknown fields', () => {
		expect(parseFromMain(wrapFromMain({ kind: 'status', channel: 'c', status }))).toEqual({
			kind: 'status',
			channel: 'c',
			status,
		});
		const extra = { ...status, injected: true } as MainStatus;
		expect(
			(
				parseFromMain(wrapFromMain({ kind: 'status', channel: 'c', status: extra })) as {
					status: MainStatus;
				}
			).status,
		).toEqual(status);
		const broken = { ...status, padConnected: 'yes' } as unknown as MainStatus;
		expect(
			parseFromMain(wrapFromMain({ kind: 'status', channel: 'c', status: broken })),
		).toBeNull();
		expect(parseFromMain(wrapFromMain({ kind: 'ready', channel: '' }))).toBeNull();
	});
});

describe('trusted ISOLATED shortcuts', () => {
	function setup(open = false, helpHandled = true) {
		const listeners = new Map<string, (event: Event) => void>();
		const target: ShortcutTarget = {
			addEventListener: (type, listener) => listeners.set(type, listener),
			removeEventListener: (type) => listeners.delete(type),
		};
		let overlayOpen = open;
		const onToggle = vi.fn();
		const onHelp = vi.fn();
		const uninstall = installShortcuts(
			{
				combos: () => DEFAULT_CONFIG,
				onToggle,
				onHelp: () => {
					onHelp();
					return helpHandled;
				},
				onEscape: () => {
					const consumed = overlayOpen;
					overlayOpen = false;
					return consumed;
				},
			},
			target,
		);
		const fire = (type: string, props: Record<string, unknown>) => {
			const event = {
				isTrusted: true,
				repeat: false,
				ctrlKey: false,
				altKey: false,
				shiftKey: false,
				metaKey: false,
				preventDefault: vi.fn(),
				stopImmediatePropagation: vi.fn(),
				...props,
			};
			listeners.get(type)?.(event as unknown as Event);
			return event;
		};
		return { fire, onToggle, onHelp, uninstall, listeners };
	}

	it('ignores synthetic page events so pages cannot forge F8', () => {
		const h = setup();
		const forged = h.fire('keydown', { code: 'F8', isTrusted: false });
		expect(h.onToggle).not.toHaveBeenCalled();
		expect(forged.preventDefault).not.toHaveBeenCalled();
	});

	it('handles and fully swallows toggle/help including repeat and keyup', () => {
		const h = setup();
		const down = h.fire('keydown', { code: 'F8' });
		expect(h.onToggle).toHaveBeenCalledOnce();
		expect(down.stopImmediatePropagation).toHaveBeenCalled();
		const repeat = h.fire('keydown', { code: 'F8', repeat: true });
		expect(repeat.preventDefault).toHaveBeenCalled();
		expect(h.onToggle).toHaveBeenCalledOnce();
		expect(h.fire('keyup', { code: 'F8' }).preventDefault).toHaveBeenCalled();
		expect(h.fire('keyup', { code: 'F8' }).preventDefault).not.toHaveBeenCalled();

		h.fire('keydown', { code: 'F9', shiftKey: true });
		expect(h.onHelp).toHaveBeenCalledOnce();
		h.fire('keyup', { code: 'F9' });
		expect(h.fire('keydown', { code: 'F9' }).preventDefault).not.toHaveBeenCalled();
	});

	it('consumes Escape only when it closes the overlay', () => {
		const closed = setup(false);
		expect(closed.fire('keydown', { code: 'Escape' }).preventDefault).not.toHaveBeenCalled();
		const open = setup(true);
		expect(open.fire('keydown', { code: 'Escape' }).preventDefault).toHaveBeenCalled();
		expect(open.fire('keyup', { code: 'Escape' }).preventDefault).toHaveBeenCalled();
	});

	it('uninstalls every listener', () => {
		const h = setup();
		h.uninstall();
		expect(h.listeners.size).toBe(0);
	});

	it('never traps a key whose keyup was dropped (macOS Meta chords)', () => {
		const h = setup();
		h.fire('keydown', { code: 'F8' });
		// No keyup arrives. The next fresh press is a new toggle, not swallowed residue.
		h.fire('keydown', { code: 'F8' });
		expect(h.onToggle).toHaveBeenCalledTimes(2);
		// A fresh non-shortcut press of a stale code passes through to the page.
		h.fire('keydown', { code: 'F9', shiftKey: true });
		const plain = h.fire('keydown', { code: 'F9' });
		expect(plain.preventDefault).not.toHaveBeenCalled();
	});

	it('passes the help combo through in frames without an overlay', () => {
		const h = setup(false, false);
		const help = h.fire('keydown', { code: 'F9', shiftKey: true });
		expect(h.onHelp).toHaveBeenCalledOnce();
		expect(help.preventDefault).not.toHaveBeenCalled();
		expect(h.fire('keyup', { code: 'F9' }).preventDefault).not.toHaveBeenCalled();
	});

	it('handles non-Escape unlock combos (Shift+F8, standalone ControlRight) and leaves bare Escape alone', () => {
		const listeners = new Map<string, (event: Event) => void>();
		let unlockCombo = { code: 'F8', ctrl: false, alt: false, shift: true, meta: false };
		let locked = true;
		const onUnlock = vi.fn(() => locked);
		const onEscape = vi.fn(() => false);
		installShortcuts(
			{
				combos: () => ({ ...DEFAULT_CONFIG, unlockCombo }),
				onToggle: vi.fn(),
				onHelp: () => true,
				onUnlock,
				onEscape,
			},
			{
				addEventListener: (type, listener) => listeners.set(type, listener),
				removeEventListener: (type) => listeners.delete(type),
			},
		);
		const fire = (type: string, props: Record<string, unknown>) => {
			const event = {
				isTrusted: true,
				repeat: false,
				ctrlKey: false,
				altKey: false,
				shiftKey: false,
				metaKey: false,
				preventDefault: vi.fn(),
				stopImmediatePropagation: vi.fn(),
				...props,
			};
			listeners.get(type)?.(event as unknown as Event);
			return event;
		};

		const down = fire('keydown', { code: 'F8', shiftKey: true });
		expect(onUnlock).toHaveBeenCalledTimes(1);
		expect(down.preventDefault).toHaveBeenCalled();
		expect(down.stopImmediatePropagation).toHaveBeenCalled();
		expect(fire('keyup', { code: 'F8' }).preventDefault).toHaveBeenCalled();

		// Standalone modifier unlock (ControlRight): fires on keydown and swallows keyup.
		unlockCombo = { code: 'ControlRight', ctrl: false, alt: false, shift: false, meta: false };
		const rctrlDown = fire('keydown', { code: 'ControlRight', ctrlKey: true });
		expect(onUnlock).toHaveBeenCalledTimes(2);
		expect(rctrlDown.preventDefault).toHaveBeenCalled();
		expect(fire('keyup', { code: 'ControlRight' }).preventDefault).toHaveBeenCalled();

		// Unlocked (onUnlock returns false): key passes through untouched.
		locked = false;
		const unlocked = fire('keydown', { code: 'ControlRight', ctrlKey: true });
		expect(onUnlock).toHaveBeenCalledTimes(3);
		expect(unlocked.preventDefault).not.toHaveBeenCalled();

		// Bare Escape never routes through onUnlock.
		locked = true;
		unlockCombo = { code: 'Escape', ctrl: false, alt: false, shift: false, meta: false };
		fire('keydown', { code: 'Escape' });
		expect(onUnlock).toHaveBeenCalledTimes(3);
		expect(onEscape).toHaveBeenCalledOnce();
	});
});

describe('overlay Escape and channel ownership', () => {
	it('first Escape closes only an open nested dropdown, the next closes the overlay', () => {
		let dropdownOpen = true;
		const close = vi.fn();
		const dismiss = () => {
			const was = dropdownOpen;
			dropdownOpen = false;
			return was;
		};
		expect(handleOverlayEscape(true, dismiss, close)).toBe(true);
		expect(close).not.toHaveBeenCalled();
		expect(handleOverlayEscape(true, dismiss, close)).toBe(true);
		expect(close).toHaveBeenCalledOnce();
		expect(handleOverlayEscape(false, dismiss, close)).toBe(false);
	});

	it('never lets a forged ready/status redirect an established MAIN channel', () => {
		expect(acceptMainChannel(null, 'main-1')).toBe('main-1');
		expect(acceptMainChannel('main-1', 'main-1')).toBe('main-1');
		expect(acceptMainChannel('main-1', 'evil')).toBeNull();
	});
});
