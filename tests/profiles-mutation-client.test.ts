import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeProfilesState } from '../src/core/profiles';
import {
	importProfiles,
	mutateProfiles,
	readProfilesAuthority,
} from '../src/shared/profiles-mutation-client';

const sendMessage = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
	(globalThis as unknown as { chrome: unknown }).chrome = {
		runtime: { sendMessage },
	};
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('mutateProfiles', () => {
	it('reads authority through dedicated worker route', async () => {
		const state = normalizeProfilesState({ globals: { enabled: false } });
		sendMessage.mockResolvedValue({ ok: true, state });
		await expect(readProfilesAuthority()).resolves.toEqual(state);
		expect(sendMessage).toHaveBeenCalledWith({ __padmonk: 'profiles-read' });
	});

	it('rejects worker read failures instead of returning stale local state', async () => {
		sendMessage.mockResolvedValue({ ok: false, error: 'worker unavailable' });
		await expect(readProfilesAuthority()).rejects.toThrow('worker unavailable');
	});

	it('rejects non-canonical authority responses instead of laundering shallow records', async () => {
		sendMessage.mockResolvedValue({ ok: true, state: { profiles: [] } });
		await expect(readProfilesAuthority()).rejects.toThrow('Invalid profiles read response');
	});

	it('returns the committed authority snapshot from mutations (no reread)', async () => {
		const state = normalizeProfilesState({ revision: 4, globals: { enabled: false } });
		sendMessage.mockResolvedValue({ ok: true, state, changed: true });

		await expect(
			mutateProfiles({ type: 'update-globals', patch: { enabled: false } }),
		).resolves.toEqual({ ok: true, state, changed: true });
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(sendMessage).toHaveBeenCalledWith({
			__padmonk: 'profiles-mutation',
			command: { type: 'update-globals', patch: { enabled: false } },
		});
	});

	it('rejects acknowledgement-only success without a state snapshot', async () => {
		sendMessage.mockResolvedValue({ ok: true });
		await expect(
			mutateProfiles({ type: 'update-globals', patch: { enabled: false } }),
		).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation response' });
	});

	it('sends validated-import state over dedicated worker route', async () => {
		const state = normalizeProfilesState({ globals: { enabled: false } });
		sendMessage.mockResolvedValue({ ok: true, state, changed: true });

		await expect(importProfiles(state)).resolves.toEqual({ ok: true, state, changed: true });
		expect(sendMessage).toHaveBeenCalledWith({ __padmonk: 'profiles-import', state });
	});

	it('keeps structured worker failures visible to callers', async () => {
		sendMessage.mockResolvedValue({ ok: false, error: 'disk full' });

		await expect(
			mutateProfiles({ type: 'update-globals', patch: { enabled: false } }),
		).resolves.toEqual({ ok: false, error: 'disk full' });
	});

	it('converts runtime failures and malformed replies into structured failures', async () => {
		sendMessage.mockRejectedValue(new Error('worker unavailable'));
		await expect(
			mutateProfiles({ type: 'update-globals', patch: { enabled: false } }),
		).resolves.toEqual({ ok: false, error: 'worker unavailable' });

		for (const malformed of [
			{ ok: true, state: {}, changed: true },
			{ ok: true, extra: true },
			{ ok: true, state: [], changed: false },
			{ ok: true, state: normalizeProfilesState(undefined) },
		]) {
			sendMessage.mockResolvedValue(malformed);
			await expect(
				mutateProfiles({ type: 'update-globals', patch: { enabled: false } }),
			).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation response' });
		}
	});
});
