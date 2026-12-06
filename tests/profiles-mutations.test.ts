import { describe, expect, it, vi } from 'vitest';
import { addProfile, createProfile, normalizeProfilesState } from '../src/core/profiles';
import type { ProfilesState } from '../src/core/profiles';
import { ProfilesMutationOwner } from '../src/background/profiles-mutations';

function memoryStorage(initial: ProfilesState) {
	let state = initial;
	return {
		read: async () => state,
		write: async (next: ProfilesState) => {
			state = next;
		},
		state: () => state,
	};
}

describe('ProfilesMutationOwner', () => {
	it('queues delayed initialization ahead of mutations without losing state', async () => {
		let state = normalizeProfilesState(undefined);
		let releaseRead: (() => void) | undefined;
		const owner = new ProfilesMutationOwner({
			read: () =>
				new Promise<ProfilesState>((resolve) => {
					releaseRead = () => {
						releaseRead = undefined;
						resolve(state);
					};
				}),
			write: async (next) => {
				state = next;
			},
		});

		const initializing = owner.readAuthority();
		const mutation = owner.mutate({ type: 'update-globals', patch: { enabled: false } });
		await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
		releaseRead?.();
		await expect(initializing).resolves.toEqual(state);
		// Mutation gets a second fresh authority read; resolve it and verify it did
		// not write an obsolete initialization snapshot over durable preference.
		await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
		releaseRead?.();
		await expect(mutation).resolves.toEqual({ ok: true });
		expect(state.globals.enabled).toBe(false);
		expect(state.profiles[0].id).toBeTruthy();
	});

	it('serializes interleaved narrow commands without losing unrelated edits', async () => {
		const storage = memoryStorage(normalizeProfilesState(undefined));
		const owner = new ProfilesMutationOwner(storage);

		const [enabled, game] = await Promise.all([
			owner.mutate({ type: 'update-globals', patch: { enabled: false } }),
			owner.mutate({
				type: 'observe-seen-game',
				productId: 'GAME1',
				observation: { name: 'Halo', slug: 'halo', touchLastSeen: true },
			}),
		]);

		expect(enabled).toEqual({ ok: true });
		expect(game).toEqual({ ok: true });
		expect(storage.state().globals.enabled).toBe(false);
		expect(storage.state().seenGames.GAME1).toMatchObject({ name: 'Halo', slug: 'halo' });
		expect(storage.state().revision).toBe(2);
	});

	it('accepts legacy observation with unsafe imageUrl and persists name without image', async () => {
		const storage = memoryStorage(normalizeProfilesState(undefined));
		const owner = new ProfilesMutationOwner(storage);

		await expect(
			owner.mutate({
				type: 'observe-seen-game',
				productId: 'GAME1',
				observation: {
					name: 'Halo',
					slug: 'halo',
					imageUrl: 'https://cdn.example.com/og.png',
					touchLastSeen: true,
				},
			}),
		).resolves.toEqual({ ok: true });
		expect(storage.state().seenGames.GAME1).toMatchObject({ name: 'Halo', slug: 'halo' });
		expect(storage.state().seenGames.GAME1).not.toHaveProperty('imageUrl');
	});

	it('accepts a touch-only seen-game observation', async () => {
		const storage = memoryStorage(normalizeProfilesState(undefined));
		const owner = new ProfilesMutationOwner(storage);

		await expect(
			owner.mutate({
				type: 'observe-seen-game',
				productId: 'GAME1',
				observation: { touchLastSeen: true },
			}),
		).resolves.toEqual({ ok: true });
		expect(storage.state().seenGames.GAME1.lastSeen).toEqual(expect.any(Number));
	});

	it('refresh observation keeps lastSeen stable and cannot recreate removed entry', async () => {
		const initial = normalizeProfilesState({
			seenGames: { GAME1: { name: 'Halo', slug: 'halo', lastSeen: 7 } },
		});
		const storage = memoryStorage(initial);
		const owner = new ProfilesMutationOwner(storage);
		await expect(
			owner.mutate({
				type: 'observe-seen-game',
				productId: 'GAME1',
				observation: {
					name: 'Halo Infinite',
					touchLastSeen: false,
					requireExisting: true,
				},
			}),
		).resolves.toEqual({ ok: true });
		expect(storage.state().seenGames.GAME1.lastSeen).toBe(7);

		delete storage.state().seenGames.GAME1;
		await expect(
			owner.mutate({
				type: 'observe-seen-game',
				productId: 'GAME1',
				observation: { name: 'Halo Infinite', touchLastSeen: false, requireExisting: true },
			}),
		).resolves.toEqual({ ok: true });
		expect(storage.state().seenGames.GAME1).toBeUndefined();
	});

	it('merges concurrent seen-game observations without erasing rich fields', async () => {
		const storage = memoryStorage(
			normalizeProfilesState({
				seenGames: {
					GAME1: {
						name: 'Halo Infinite',
						slug: 'halo-infinite',
						imageUrl: 'https://store-images.s-microsoft.com/image/apps.1.2.rich.png',
						lastSeen: 7,
					},
				},
			}),
		);
		const owner = new ProfilesMutationOwner(storage);
		const result = await owner.mutate({
			type: 'observe-seen-game',
			productId: 'GAME1',
			observation: { name: 'Halo', slug: 'halo', touchLastSeen: false },
		});
		expect(result.ok).toBe(true);
		expect(storage.state().seenGames.GAME1).toMatchObject({
			name: 'Halo Infinite',
			imageUrl: 'https://store-images.s-microsoft.com/image/apps.1.2.rich.png',
			lastSeen: 7,
		});
	});

	it('merges concurrent per-input binding deltas and preserves explicit deletion', async () => {
		const initial = normalizeProfilesState(undefined);
		const profile = initial.profiles[0];
		const removedInput = Object.keys(profile.bindings)[0];
		const storage = memoryStorage(initial);
		const owner = new ProfilesMutationOwner(storage);

		const [left, right, remove] = await Promise.all([
			owner.mutate({
				type: 'update-profile-bindings',
				id: profile.id,
				delta: { KeyQ: { t: 'b', i: 0 } },
			}),
			owner.mutate({
				type: 'update-profile-bindings',
				id: profile.id,
				delta: { KeyE: { t: 'b', i: 1 } },
			}),
			owner.mutate({
				type: 'update-profile-bindings',
				id: profile.id,
				delta: { [removedInput]: null },
			}),
		]);

		expect([left, right, remove]).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
		expect(storage.state().profiles[0].bindings).toMatchObject({
			KeyQ: { t: 'b', i: 0 },
			KeyE: { t: 'b', i: 1 },
		});
		expect(storage.state().profiles[0].bindings[removedInput]).toBeUndefined();
	});

	it('commits one combined profile save with exactly one read and write', async () => {
		let state = normalizeProfilesState(undefined);
		const profile = state.profiles[0];
		const removedInput = Object.keys(profile.bindings)[0];
		const read = vi.fn(async () => state);
		const write = vi.fn(async (next: ProfilesState) => {
			state = next;
		});
		const owner = new ProfilesMutationOwner({ read, write });

		await expect(
			owner.mutate({
				type: 'save-profile',
				id: profile.id,
				patch: { sensitivity: 0.02, invertY: true },
				delta: { [removedInput]: null, KeyQ: { t: 'b', i: 0 } },
			}),
		).resolves.toEqual({ ok: true });

		expect(read).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledTimes(1);
		expect(state.revision).toBe(1);
		expect(state.profiles[0]).toMatchObject({ sensitivity: 0.02, invertY: true });
		expect(state.profiles[0].bindings[removedInput]).toBeUndefined();
		expect(state.profiles[0].bindings.KeyQ).toEqual({ t: 'b', i: 0 });
	});

	it('keeps combined save between queued unrelated mutations', async () => {
		let state = normalizeProfilesState(undefined);
		const profile = state.profiles[0];
		const writes: ProfilesState[] = [];
		const owner = new ProfilesMutationOwner({
			read: async () => state,
			write: async (next) => {
				state = next;
				writes.push(next);
			},
		});

		const [before, saved, after] = await Promise.all([
			owner.mutate({ type: 'update-globals', patch: { enabled: false } }),
			owner.mutate({
				type: 'save-profile',
				id: profile.id,
				patch: { sensitivity: 0.02 },
				delta: { KeyQ: { t: 'b', i: 0 } },
			}),
			owner.mutate({
				type: 'observe-seen-game',
				productId: 'GAME1',
				observation: { name: 'Halo', touchLastSeen: true },
			}),
		]);

		expect([before, saved, after]).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
		expect(writes).toHaveLength(3);
		expect(writes.map((state) => state.revision)).toEqual([1, 2, 3]);
		expect(writes[0].globals.enabled).toBe(false);
		expect(writes[0].profiles[0].sensitivity).toBe(profile.sensitivity);
		expect(writes[1].profiles[0]).toMatchObject({ sensitivity: 0.02 });
		expect(writes[1].profiles[0].bindings.KeyQ).toEqual({ t: 'b', i: 0 });
		expect(writes[1].seenGames.GAME1).toBeUndefined();
		expect(writes[2].seenGames.GAME1).toMatchObject({ name: 'Halo' });
	});

	it('rejects an invalid combined patch or delta without writing', async () => {
		const state = normalizeProfilesState(undefined);
		const write = vi.fn();
		const owner = new ProfilesMutationOwner({ read: async () => state, write });
		const id = state.profiles[0].id;

		await expect(
			owner.mutate({
				type: 'save-profile',
				id,
				patch: { sensitivity: 0.02 },
				delta: { KeyQ: { nope: true } },
			}),
		).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation command' });
		await expect(
			owner.mutate({
				type: 'save-profile',
				id,
				patch: { id: 'forged' },
				delta: { KeyQ: { t: 'b', i: 0 } },
			}),
		).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation command' });
		expect(write).not.toHaveBeenCalled();
	});

	it('revalidates profile IDs against state freshly read for each queued command', async () => {
		const removable = createProfile('Secondary');
		const storage = memoryStorage(addProfile(normalizeProfilesState(undefined), removable));
		const owner = new ProfilesMutationOwner(storage);

		const deleted = owner.mutate({ type: 'delete-profile', id: removable.id });
		const stale = owner.mutate({
			type: 'save-profile',
			id: removable.id,
			patch: { sensitivity: 0.02 },
			delta: {},
		});

		await expect(deleted).resolves.toMatchObject({ ok: true });
		await expect(stale).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation command' });
		expect(storage.state().profiles).toHaveLength(1);
	});

	it('removes game listing and assignment, then permits a normal future observation', async () => {
		const productId = '9N872NBW5XG5';
		const initial = normalizeProfilesState({
			revision: 8,
			seenGames: { [productId]: { name: 'Call of Duty', slug: 'call-of-duty', lastSeen: 1 } },
		});
		const stateWithAssignment = {
			...initial,
			gameDefaults: { [productId]: initial.profiles[0].id },
		};
		const storage = memoryStorage(stateWithAssignment);
		const owner = new ProfilesMutationOwner(storage);

		await expect(owner.mutate({ type: 'remove-seen-game', productId })).resolves.toEqual({
			ok: true,
		});
		expect(storage.state().seenGames[productId]).toBeUndefined();
		expect(storage.state().gameDefaults[productId]).toBeUndefined();
		expect(storage.state().revision).toBe(9);

		await expect(
			owner.mutate({
				type: 'observe-seen-game',
				productId,
				observation: { name: 'Call of Duty', touchLastSeen: true },
			}),
		).resolves.toEqual({ ok: true });
		expect(storage.state().seenGames[productId]).toMatchObject({ name: 'Call of Duty' });
		expect(storage.state().gameDefaults[productId]).toBeUndefined();
	});

	it('removes imported noncanonical game key exactly', async () => {
		const productId = 'GAME-OLD';
		const initial = normalizeProfilesState({
			revision: 8,
			seenGames: { [productId]: { name: 'Legacy game', slug: '', lastSeen: 1 } },
		});
		const stateWithAssignment = {
			...initial,
			gameDefaults: { [productId]: initial.profiles[0].id },
		};
		const storage = memoryStorage(stateWithAssignment);
		const owner = new ProfilesMutationOwner(storage);

		await expect(owner.mutate({ type: 'remove-seen-game', productId })).resolves.toEqual({
			ok: true,
		});
		expect(storage.state().seenGames[productId]).toBeUndefined();
		expect(storage.state().gameDefaults[productId]).toBeUndefined();
		expect(storage.state().revision).toBe(9);
	});

	it('treats unknown remove as clean no-op and rejects malformed removal payloads', async () => {
		const state = normalizeProfilesState({ revision: 8 });
		const write = vi.fn();
		const owner = new ProfilesMutationOwner({ read: async () => state, write });

		await expect(
			owner.mutate({ type: 'remove-seen-game', productId: 'C17GQF31D617' }),
		).resolves.toEqual({
			ok: true,
		});
		await expect(
			owner.mutate({ type: 'remove-seen-game', productId: 'c17gqf31d617' }),
		).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation command' });
		await expect(
			owner.mutate({ type: 'remove-seen-game', productId: 'C17GQF31D617', extra: true }),
		).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation command' });
		expect(write).not.toHaveBeenCalled();
		expect(state.revision).toBe(8);
	});

	it('clears every game default atomically, accepts exact command only, and no-ops when empty', async () => {
		let state = normalizeProfilesState({
			revision: 8,
			gameDefaults: { GAME1: 'p1' },
			seenGames: { GAME1: { name: 'Halo', slug: 'halo', lastSeen: 4 } },
			profiles: [{ id: 'p1', name: 'Primary' }],
		});
		const write = vi.fn(async (next: ProfilesState) => {
			state = next;
		});
		const owner = new ProfilesMutationOwner({ read: async () => state, write });

		await expect(owner.mutate({ type: 'clear-all-game-defaults' })).resolves.toEqual({ ok: true });
		expect(state.gameDefaults).toEqual({});
		expect(state.seenGames.GAME1.lastSeen).toBe(4);
		expect(state.revision).toBe(9);
		expect(write).toHaveBeenCalledTimes(1);

		await expect(owner.mutate({ type: 'clear-all-game-defaults' })).resolves.toEqual({ ok: true });
		await expect(owner.mutate({ type: 'clear-all-game-defaults', extra: true })).resolves.toEqual({
			ok: false,
			error: 'Invalid profiles mutation command',
		});
		expect(write).toHaveBeenCalledTimes(1);
		expect(state.revision).toBe(9);
	});

	it('rejects malformed and stale-reference commands without writing', async () => {
		const state = normalizeProfilesState(undefined);
		const write = vi.fn();
		const owner = new ProfilesMutationOwner({ read: async () => state, write });

		await expect(owner.mutate({ type: 'replace-state', source: 'import', state })).resolves.toEqual(
			{ ok: false, error: 'Invalid profiles mutation command' },
		);
		await expect(
			owner.mutate({ type: 'set-global-default', profileId: 'missing' }),
		).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation command' });
		await expect(
			owner.mutate({ type: 'update-profile', id: state.profiles[0].id, patch: { id: 'forged' } }),
		).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation command' });
		await expect(
			owner.mutate({
				type: 'update-profile',
				id: state.profiles[0].id,
				patch: { name: undefined },
			}),
		).resolves.toEqual({ ok: false, error: 'Invalid profiles mutation command' });
		expect(write).not.toHaveBeenCalled();
	});

	it('replaces imports at current revision plus one instead of trusting exported revision', async () => {
		const current = normalizeProfilesState({ revision: 4, globals: { enabled: true } });
		const replacement = normalizeProfilesState({ revision: 99, globals: { enabled: false } });
		const storage = memoryStorage(current);
		const owner = new ProfilesMutationOwner(storage);

		await expect(owner.importValidated(replacement)).resolves.toEqual({ ok: true });
		expect(storage.state()).toMatchObject({ revision: 5, globals: { enabled: false } });
	});

	it('imports only canonical states and leaves authority unchanged when import write fails', async () => {
		const current = normalizeProfilesState({ globals: { enabled: true } });
		const replacement = normalizeProfilesState({ globals: { enabled: false } });
		const state = current;
		const write = vi.fn(async (_next: ProfilesState) => {
			throw new Error('disk full');
		});
		const owner = new ProfilesMutationOwner({ read: async () => state, write });

		await expect(owner.importValidated({ ...replacement, profiles: [] })).resolves.toEqual({
			ok: false,
			error: 'Invalid imported profiles state',
		});
		expect(write).not.toHaveBeenCalled();

		await expect(owner.importValidated(replacement)).resolves.toEqual({
			ok: false,
			error: 'disk full',
		});
		expect(state).toEqual(current);
		expect(write).toHaveBeenCalledTimes(1);
	});

	it('recovers queue after rejected persistence and returns structured failure', async () => {
		let state = normalizeProfilesState(undefined);
		let writes = 0;
		let rejectFirst: ((reason: Error) => void) | undefined;
		const owner = new ProfilesMutationOwner({
			read: async () => state,
			write: async (next) => {
				writes++;
				if (writes === 1) {
					return new Promise<void>((_resolve, reject) => {
						rejectFirst = reject;
					});
				}
				state = next;
			},
		});

		const failed = owner.mutate({ type: 'update-globals', patch: { enabled: false } });
		const recovered = owner.mutate({ type: 'update-globals', patch: { locale: 'de' } });
		await vi.waitFor(() => expect(rejectFirst).toBeTypeOf('function'));
		expect(writes).toBe(1);
		rejectFirst?.(new Error('disk full'));

		await expect(failed).resolves.toEqual({ ok: false, error: 'disk full' });
		await expect(recovered).resolves.toMatchObject({ ok: true });
		expect(state.globals.enabled).toBe(true);
		expect(state.globals.locale).toBe('de');
	});

	it('allows importValidated to recover over an unreadable corrupt Sync state', async () => {
		const replacement = normalizeProfilesState({ globals: { enabled: false } });
		let written: ProfilesState | null = null;
		const owner = new ProfilesMutationOwner({
			read: async () => {
				throw new Error('padmonk: profiles Sync backup is incomplete or corrupt');
			},
			write: async (next) => {
				written = next;
			},
		});

		await expect(owner.importValidated(replacement)).resolves.toEqual({ ok: true });
		expect(written).toMatchObject({ revision: 1, globals: { enabled: false } });
	});
});
