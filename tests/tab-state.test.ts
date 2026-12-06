import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseTabState, queryTabState } from '../src/shared/tab-state';

const sendMessage = vi.fn();

function installChrome(): void {
	(globalThis as unknown as { chrome: unknown }).chrome = { tabs: { sendMessage } };
}

afterEach(() => {
	vi.useRealTimers();
	sendMessage.mockReset();
});

describe('queryTabState', () => {
	it('returns the bridge reply from the top frame', async () => {
		installChrome();
		sendMessage.mockResolvedValue({ productId: 'P', slug: null, activeProfileId: 'p1' });
		await expect(queryTabState(7)).resolves.toEqual({
			productId: 'P',
			slug: null,
			activeProfileId: 'p1',
		});
		expect(sendMessage).toHaveBeenCalledWith(7, { __padmonk: 'tab-state' }, { frameId: 0 });
	});

	it('falls back to null when the tab has no receiver', async () => {
		installChrome();
		sendMessage.mockRejectedValue(new Error('Receiving end does not exist'));
		await expect(queryTabState(7)).resolves.toBeNull();
	});

	it('times out a stalled tab instead of hanging the Popup', async () => {
		vi.useFakeTimers();
		installChrome();
		sendMessage.mockReturnValue(new Promise(() => undefined));
		const pending = queryTabState(7, 800);
		await vi.advanceTimersByTimeAsync(800);
		await expect(pending).resolves.toBeNull();
	});

	it('rejects malformed replies', () => {
		expect(parseTabState({ productId: 1, slug: null, activeProfileId: null })).toBeNull();
		expect(parseTabState(null)).toBeNull();
	});
});
