import { describe, expect, it, vi } from 'vitest';
import {
	CoalescedMutationDispatcher,
	type CoalescingClock,
} from '../src/popup/coalesced-mutation-dispatch';

type Timer = ReturnType<typeof setTimeout>;

function fakeClock(): { clock: CoalescingClock; runAll(): void } {
	let next = 0;
	const callbacks = new Map<Timer, () => void>();
	return {
		clock: {
			set(callback) {
				const handle = next++ as unknown as Timer;
				callbacks.set(handle, callback);
				return handle;
			},
			clear(handle) {
				callbacks.delete(handle);
			},
		},
		runAll() {
			for (const callback of [...callbacks.values()]) callback();
		},
	};
}

describe('coalesced popup slider dispatch', () => {
	it('bounds hundreds of inputs to one trailing write per profile/field', () => {
		const { clock, runAll } = fakeClock();
		const send = vi.fn();
		const dispatcher = new CoalescedMutationDispatcher(send, 80, clock);

		for (let value = 0; value < 500; value++) dispatcher.schedule('alpha:sensitivity', value);
		expect(send).not.toHaveBeenCalled();
		runAll();
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenLastCalledWith('alpha:sensitivity', 499);
	});

	it('flushes terminal value once when change follows input', () => {
		const { clock } = fakeClock();
		const send = vi.fn();
		const dispatcher = new CoalescedMutationDispatcher(send, 80, clock);

		dispatcher.schedule('alpha:smoothing', 42);
		dispatcher.flush('alpha:smoothing'); // pointer release
		dispatcher.flush('alpha:smoothing'); // change after release

		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith('alpha:smoothing', 42);
	});

	it('starts pending final send during teardown despite earlier request in flight', () => {
		const { clock } = fakeClock();
		let releaseFirst: (() => void) | undefined;
		const send = vi.fn((value: number) => {
			if (value === 1)
				return new Promise<void>((resolve) => {
					releaseFirst = resolve;
				});
			return Promise.resolve();
		});
		const dispatcher = new CoalescedMutationDispatcher(
			(_key, value: number) => {
				void send(value);
			},
			80,
			clock,
		);

		dispatcher.schedule('alpha:aimMin', 1);
		dispatcher.flush('alpha:aimMin');
		dispatcher.schedule('alpha:aimMin', 2);
		dispatcher.flushAll();

		expect(send).toHaveBeenCalledTimes(2);
		expect(send).toHaveBeenNthCalledWith(2, 2);
		releaseFirst?.();
	});

	it('keeps profile and field groups independent', () => {
		const { clock, runAll } = fakeClock();
		const send = vi.fn();
		const dispatcher = new CoalescedMutationDispatcher(send, 80, clock);

		dispatcher.schedule('alpha:sensitivity', 1);
		dispatcher.schedule('alpha:smoothing', 2);
		dispatcher.schedule('bravo:sensitivity', 3);
		dispatcher.schedule('alpha:sensitivity', 4);
		runAll();

		expect(send.mock.calls).toEqual([
			['alpha:sensitivity', 4],
			['alpha:smoothing', 2],
			['bravo:sensitivity', 3],
		]);
	});

	it('cancels pending keys (including timer handle 0), predicates, and all keys without sending', () => {
		const { clock, runAll } = fakeClock();
		const send = vi.fn();
		const dispatcher = new CoalescedMutationDispatcher(send, 80, clock);

		// First scheduled timer receives handle 0 in fakeClock().
		dispatcher.schedule('alpha:sensitivity', 10);
		dispatcher.schedule('alpha:smoothing', 20);
		dispatcher.schedule('bravo:sensitivity', 30);

		dispatcher.cancel('alpha:sensitivity');
		dispatcher.cancelWhere((key) => key.startsWith('alpha:'));
		runAll();

		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith('bravo:sensitivity', 30);

		dispatcher.schedule('bravo:aimMin', 40);
		dispatcher.cancelAll();
		runAll();
		expect(send).toHaveBeenCalledTimes(1);
	});
});
