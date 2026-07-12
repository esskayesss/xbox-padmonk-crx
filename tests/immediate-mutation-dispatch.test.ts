import { describe, expect, it, vi } from 'vitest';
import { dispatchImmediately } from '../src/popup/immediate-mutation-dispatch';

describe('popup immediate mutation dispatch', () => {
	it('starts final mutation while an earlier worker request is still in flight', async () => {
		let releaseFirst: (() => void) | undefined;
		const send = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						releaseFirst = () => resolve({ ok: true });
					}),
			)
			.mockResolvedValueOnce({ ok: true });
		const settled = vi.fn();

		dispatchImmediately(send, { type: 'update-globals', patch: { enabled: false } }, settled);
		dispatchImmediately(send, { type: 'update-globals', patch: { enabled: true } }, settled);

		expect(send).toHaveBeenCalledTimes(2);
		expect(settled).not.toHaveBeenCalled();
		releaseFirst?.();
		await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
	});
});
