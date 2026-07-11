import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeProfilesState } from '../src/core/profiles';
import {
	importProfiles,
	mutateProfiles,
	mutateProfilesAndReread,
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

	it('accepts acknowledgement-only worker success; callers reread authority', async () => {
		sendMessage.mockResolvedValue({ ok: true });

		await expect(
			mutateProfiles({ type: 'update-globals', patch: { enabled: false } }),
		).resolves.toEqual({ ok: true });
		expect(sendMessage).toHaveBeenCalledWith({
			__padmonk: 'profiles-mutation',
			command: { type: 'update-globals', patch: { enabled: false } },
		});
	});

	it('rereads authoritative state only after save ACK', async () => {
		const state = normalizeProfilesState({ globals: { enabled: false } });
		const steps: string[] = [];
		sendMessage.mockImplementation(async () => {
			steps.push('ack');
			return { ok: true };
		});
		const reread = vi.fn(async () => {
			steps.push('reread');
			return state;
		});

		await expect(
			mutateProfilesAndReread(
				{
					type: 'save-profile',
					id: state.profiles[0].id,
					patch: { sensitivity: 0.02 },
					delta: {},
				},
				reread,
			),
		).resolves.toEqual({ response: { ok: true }, authority: state });
		expect(steps).toEqual(['ack', 'reread']);
		expect(sendMessage).toHaveBeenCalledWith({
			__padmonk: 'profiles-mutation',
			command: {
				type: 'save-profile',
				id: state.profiles[0].id,
				patch: { sensitivity: 0.02 },
				delta: {},
			},
		});
	});

	it('sends validated-import state over dedicated worker route', async () => {
		const state = normalizeProfilesState({ globals: { enabled: false } });
		sendMessage.mockResolvedValue({ ok: true });

		await expect(importProfiles(state)).resolves.toEqual({ ok: true });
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
			{ ok: true, state: {} },
			{ ok: true, extra: true },
			{ ok: true, state: [] },
		]) {
			sendMessage.mockResolvedValue(malformed);
			await expect(
				mutateProfiles({ type: 'update-globals', patch: { enabled: false } }),
			).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation response' });
		}
	});
});
