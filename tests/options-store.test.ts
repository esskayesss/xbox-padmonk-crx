import { describe, expect, it, vi } from 'vitest';
import { normalizeProfilesState, type ProfilesState } from '../src/core/profiles';
import { OptionsStore, type OptionsStoreDeps } from '../src/options/options-store.svelte';
import type { ProfilesChangeInfo } from '../src/shared/profiles-storage';

function stateAt(
	revision: number,
	locale: ProfilesState['globals']['locale'] = 'en',
): ProfilesState {
	const state = normalizeProfilesState(undefined);
	return { ...state, revision, globals: { ...state.globals, locale } };
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
}

function makeStore(overrides: Partial<OptionsStoreDeps> = {}) {
	let broadcast: (state: ProfilesState, info: ProfilesChangeInfo) => void = () => {};
	const unsubscribe = vi.fn();
	const deps: OptionsStoreDeps = {
		read: vi.fn(async () => stateAt(1)),
		mutate: vi.fn(async () => ({ ok: true as const, state: stateAt(2), changed: true })),
		importState: vi.fn(async (state: ProfilesState) => ({
			ok: true as const,
			state,
			changed: true,
		})),
		subscribe: vi.fn((cb) => {
			broadcast = cb;
			return unsubscribe;
		}),
		...overrides,
	};
	const store = new OptionsStore(deps);
	return {
		store,
		deps,
		unsubscribe,
		broadcast: (s: ProfilesState, reset = false) => broadcast(s, { reset }),
	};
}

describe('OptionsStore', () => {
	it('reads authority once on start and subscribes once', async () => {
		const { store, deps, unsubscribe } = makeStore({ read: vi.fn(async () => stateAt(1, 'de')) });
		expect(store.ready).toBe(false);
		const stop = store.start();
		await vi.waitFor(() => expect(store.ready).toBe(true));
		expect(deps.read).toHaveBeenCalledTimes(1);
		expect(deps.subscribe).toHaveBeenCalledTimes(1);
		expect(store.locale).toBe('de');
		stop();
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it('records an initial read failure without becoming ready', async () => {
		const { store } = makeStore({
			read: vi.fn(async () => {
				throw new Error('worker offline');
			}),
		});
		store.start();
		await vi.waitFor(() => expect(store.error).toBe('worker offline'));
		expect(store.ready).toBe(false);
		expect(store.locale).toBe('en');
	});

	it('ignores stale states, including an unflagged revision 0', () => {
		const { store } = makeStore();
		const seen: number[] = [];
		store.onAdopt((state) => seen.push(state.revision));
		expect(store.adopt(stateAt(5))).toBe(true);
		expect(store.adopt(stateAt(4))).toBe(false);
		expect(store.adopt(stateAt(0))).toBe(false);
		expect(store.adopt(stateAt(0), { reset: true })).toBe(true);
		expect(seen).toEqual([5, 0]);
	});

	it('adopts a storage reset broadcast unconditionally, then stays monotonic', async () => {
		const { store, broadcast } = makeStore({ read: vi.fn(async () => stateAt(7)) });
		store.start();
		await vi.waitFor(() => expect(store.state?.revision).toBe(7));
		broadcast(stateAt(3));
		expect(store.state?.revision).toBe(7);
		broadcast(stateAt(0, 'de'), true);
		expect(store.state?.revision).toBe(0);
		expect(store.locale).toBe('de');
		broadcast(stateAt(1));
		expect(store.state?.revision).toBe(1);
		broadcast(stateAt(0));
		expect(store.state?.revision).toBe(1);
	});

	it('adopts the committed state returned by a mutation and clears errors', async () => {
		const committed = stateAt(2);
		const { store, deps } = makeStore({
			mutate: vi.fn(async () => ({ ok: true as const, state: committed, changed: true })),
		});
		store.adopt(stateAt(1));
		store.error = 'old';
		const result = await store.mutate({ type: 'clear-all-game-defaults' });
		expect(result).toEqual({ ok: true, state: committed });
		expect(store.state).toBe(committed);
		expect(store.state?.revision).toBe(2);
		expect(store.error).toBeNull();
		expect(deps.read).not.toHaveBeenCalled();
	});

	it('records failure and re-reads authority so optimistic UI rolls back', async () => {
		const { store, deps } = makeStore({
			mutate: vi.fn(async () => ({ ok: false as const, error: 'rejected' })),
			read: vi.fn(async () => stateAt(3)),
		});
		store.adopt(stateAt(1));
		const adopted: number[] = [];
		store.onAdopt((state) => adopted.push(state.revision));
		const result = await store.mutate({ type: 'clear-all-game-defaults' });
		expect(result).toEqual({ ok: false, error: 'rejected' });
		expect(store.error).toBe('rejected');
		expect(deps.read).toHaveBeenCalledTimes(1);
		expect(adopted).toEqual([3]);
		expect(store.pending).toBe(false);
	});

	it('can leave failures out of the shared banner', async () => {
		const { store } = makeStore({
			importState: vi.fn(async () => ({ ok: false as const, error: 'quota' })),
		});
		store.adopt(stateAt(1));
		const result = await store.importState(stateAt(9), { reportError: false });
		expect(result.ok).toBe(false);
		expect(store.error).toBeNull();
	});

	it('serializes authority actions through one pending flag', async () => {
		const gate = deferred<{ ok: true; state: ProfilesState; changed: boolean }>();
		const { store, deps } = makeStore({ mutate: vi.fn(() => gate.promise) });
		store.adopt(stateAt(1));
		const first = store.mutate({ type: 'clear-all-game-defaults' });
		expect(store.pending).toBe(true);
		expect(await store.mutate({ type: 'delete-profile', id: 'x' })).toEqual({
			ok: false,
			error: 'busy',
		});
		expect(await store.importState(stateAt(7))).toEqual({ ok: false, error: 'busy' });
		gate.resolve({ ok: true, state: stateAt(2), changed: true });
		await first;
		expect(store.pending).toBe(false);
		expect(deps.mutate).toHaveBeenCalledTimes(1);
		expect(deps.importState).not.toHaveBeenCalled();
	});

	it('refuses mutations before authority is ready', async () => {
		const { store, deps } = makeStore();
		expect(await store.mutate({ type: 'clear-all-game-defaults' })).toEqual({
			ok: false,
			error: 'busy',
		});
		expect(deps.mutate).not.toHaveBeenCalled();
	});

	it('allows an import to recover when the initial read failed', async () => {
		const { store, deps } = makeStore({
			read: vi.fn(async () => {
				throw new Error('sync corrupt');
			}),
		});
		store.start();
		await vi.waitFor(() => expect(store.error).toBe('sync corrupt'));
		expect(store.ready).toBe(false);
		const imported = stateAt(4, 'fr');
		const result = await store.importState(imported);
		expect(result).toEqual({ ok: true, state: imported });
		expect(deps.importState).toHaveBeenCalledWith(imported);
		expect(store.ready).toBe(true);
		expect(store.state).toBe(imported);
		expect(store.error).toBeNull();
		expect(store.pending).toBe(false);
	});

	it('still serializes a recovery import behind an in-flight one', async () => {
		const gate = deferred<{ ok: true; state: ProfilesState; changed: boolean }>();
		const { store, deps } = makeStore({ importState: vi.fn(() => gate.promise) });
		const first = store.importState(stateAt(2));
		expect(store.pending).toBe(true);
		expect(await store.importState(stateAt(3))).toEqual({ ok: false, error: 'busy' });
		gate.resolve({ ok: true, state: stateAt(2), changed: true });
		await first;
		expect(deps.importState).toHaveBeenCalledTimes(1);
		expect(store.state?.revision).toBe(2);
	});

	it('treats a thrown transport error as a failed action', async () => {
		const { store } = makeStore({
			mutate: vi.fn(async () => {
				throw new Error('port closed');
			}),
		});
		store.adopt(stateAt(1));
		const result = await store.mutate({ type: 'clear-all-game-defaults' });
		expect(result).toEqual({ ok: false, error: 'port closed' });
		expect(store.error).toBe('port closed');
		expect(store.pending).toBe(false);
	});
});
