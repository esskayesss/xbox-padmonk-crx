import { describe, expect, it, vi } from 'vitest';
import {
	CoalescedMutationDispatcher,
	type CoalescingClock,
} from '../src/popup/coalesced-mutation-dispatch';
import {
	registerPopupFlushLifecycle,
	type PopupLifecycleTargets,
} from '../src/popup/flush-on-lifecycle';

type Timer = ReturnType<typeof setTimeout>;

function fakeClock(): CoalescingClock {
	const timer = {} as Timer;
	return {
		set: vi.fn<(callback: () => void, delayMs: number) => Timer>(() => timer),
		clear: vi.fn<(handle: Timer) => void>(),
	};
}

function lifecycleTargets(): {
	targets: PopupLifecycleTargets;
	window: EventTarget;
	document: EventTarget;
	setVisibility: (value: DocumentVisibilityState) => void;
} {
	const windowTarget = new EventTarget();
	const documentTarget = new EventTarget();
	let visibilityState: DocumentVisibilityState = 'visible';
	return {
		targets: {
			windowTarget,
			documentTarget: Object.assign(documentTarget, {
				get visibilityState(): DocumentVisibilityState {
					return visibilityState;
				},
			}),
		},
		window: windowTarget,
		document: documentTarget,
		setVisibility(value) {
			visibilityState = value;
		},
	};
}

describe('popup lifecycle flush', () => {
	it('flushes on teardown signals exactly once per queued slider value and unregisters on cleanup', () => {
		const send = vi.fn();
		const dispatcher = new CoalescedMutationDispatcher(send, 80, fakeClock());
		const { targets, window, document, setVisibility } = lifecycleTargets();
		const cleanup = registerPopupFlushLifecycle(() => dispatcher.flushAll(), targets);

		dispatcher.schedule('alpha:sensitivity', 80);
		window.dispatchEvent(new Event('pagehide'));
		setVisibility('hidden');
		document.dispatchEvent(new Event('visibilitychange'));
		window.dispatchEvent(new Event('beforeunload'));
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith('alpha:sensitivity', 80);

		dispatcher.schedule('alpha:smoothing', 12);
		cleanup();
		window.dispatchEvent(new Event('pagehide'));
		expect(send).toHaveBeenCalledTimes(1);
	});

	it('ignores visible visibilitychange events', () => {
		const flushAll = vi.fn();
		const { targets, document } = lifecycleTargets();
		const cleanup = registerPopupFlushLifecycle(flushAll, targets);

		document.dispatchEvent(new Event('visibilitychange'));
		expect(flushAll).not.toHaveBeenCalled();
		cleanup();
	});
});
