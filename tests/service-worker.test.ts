import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeProfilesState } from '../src/core/profiles';
import type { ProfilesState } from '../src/core/profiles';

type MessageListener = (
	message: unknown,
	sender: chrome.runtime.MessageSender,
	sendResponse: (response?: unknown) => void,
) => boolean | void;
type Store = Record<string, unknown>;

let localStore: Store;
let messageListener: MessageListener | undefined;
let finishLocalSet: (() => void) | undefined;
let sessionSetAccessLevel: ReturnType<typeof vi.fn>;
let installedListener: ((details: chrome.runtime.InstalledDetails) => void) | undefined;
let tabRemovedListener: ((tabId: number) => void) | undefined;
let sessionStore: Store;
let sessionGet: ReturnType<typeof vi.fn>;
let storageChangeListeners: Array<
	(changes: { [key: string]: chrome.storage.StorageChange }, area: chrome.storage.AreaName) => void
>;

const contentSender = {
	id: 'test',
	tab: { id: 7 },
	frameId: 0,
	url: 'https://play.xbox.com/stream/9NCJSXWZTP88/halo',
} as chrome.runtime.MessageSender;
const optionsSender = {
	id: 'test',
	url: 'chrome-extension://test/src/options/index.html#/settings',
} as chrome.runtime.MessageSender;

function makeImmediateArea(store: () => Store) {
	return {
		get(key: string, cb: (items: Store) => void) {
			const current = store();
			cb(key in current ? { [key]: current[key] } : {});
		},
		set(items: Store, cb?: () => void) {
			Object.assign(store(), items);
			cb?.();
		},
		remove(key: string | string[], cb?: () => void) {
			const s = store();
			for (const k of Array.isArray(key) ? key : [key]) delete s[k];
			cb?.();
		},
	};
}

function installChrome(state: ProfilesState): void {
	localStore = { profiles: state };
	sessionSetAccessLevel = vi.fn(() => Promise.resolve());
	const syncStore: Store = {};
	sessionStore = {};
	storageChangeListeners = [];
	tabRemovedListener = undefined;
	sessionGet = vi.fn((key: string | null, cb: (items: Store) => void) => {
		cb(
			key === null ? { ...sessionStore } : key in sessionStore ? { [key]: sessionStore[key] } : {},
		);
	});
	const local = makeImmediateArea(() => localStore);
	local.set = (items, cb) => {
		finishLocalSet = () => {
			Object.assign(localStore, items);
			cb?.();
		};
	};

	(globalThis as unknown as { chrome: unknown }).chrome = {
		runtime: {
			id: 'test',
			onInstalled: {
				addListener: (listener: (details: chrome.runtime.InstalledDetails) => void) => {
					installedListener = listener;
				},
			},
			onStartup: { addListener: vi.fn() },
			onMessage: {
				addListener: (listener: MessageListener) => {
					messageListener = listener;
				},
			},
			setUninstallURL: vi.fn(),
			openOptionsPage: vi.fn(() => Promise.resolve()),
			getManifest: () => ({ version: '1.0.0' }),
			getURL: (path: string) => `chrome-extension://test/${path}`,
		},
		storage: {
			local,
			sync: makeImmediateArea(() => syncStore),
			session: {
				...makeImmediateArea(() => sessionStore),
				get: sessionGet,
				setAccessLevel: sessionSetAccessLevel,
			},
			onChanged: {
				addListener: (
					listener: (
						changes: { [key: string]: chrome.storage.StorageChange },
						area: chrome.storage.AreaName,
					) => void,
				) => {
					storageChangeListeners.push(listener);
				},
				removeListener: vi.fn(),
			},
		},
		action: { setIcon: vi.fn(() => Promise.resolve()), setTitle: vi.fn(() => Promise.resolve()) },
		tabs: {
			onRemoved: {
				addListener: (listener: (tabId: number) => void) => {
					tabRemovedListener = listener;
				},
			},
			create: vi.fn((_options, callback: (tab: { id: number }) => void) => callback({ id: 41 })),
			update: vi.fn((_tabId, _options, callback: () => void) => callback()),
			remove: vi.fn((_tabId, callback: () => void) => callback()),
		},
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => {
	vi.resetModules();
	vi.useFakeTimers();
	messageListener = undefined;
	finishLocalSet = undefined;
	installedListener = undefined;
	installChrome(normalizeProfilesState(undefined));
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.resetModules();
});

describe('service-worker lifecycle', () => {
	it('sets the Padmonk uninstall survey URL on installation', async () => {
		await import('../src/background/service-worker');
		installedListener?.({ reason: 'install' } as chrome.runtime.InstalledDetails);
		expect(chrome.runtime.setUninstallURL).toHaveBeenCalledWith(
			'https://reviews.esskayesss.dev/uninstall/padmonk',
		);
	});
});

describe('service-worker profiles mutation relay', () => {
	it('logs bounded session-access failure then retries successfully', async () => {
		sessionSetAccessLevel.mockRejectedValueOnce(new Error('not ready'));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await import('../src/background/service-worker');
		await flushMicrotasks();
		expect(sessionSetAccessLevel).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(250);
		await flushMicrotasks();
		expect(sessionSetAccessLevel).toHaveBeenCalledTimes(2);
		expect(warn).toHaveBeenCalledWith(
			'padmonk: setSessionAccessLevel failed (attempt 1):',
			expect.any(Error),
		);
		warn.mockRestore();
	});

	it('rejects unauthorized import routes before storage writes', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const replacement = normalizeProfilesState({ globals: { enabled: false } });

		const keepChannelOpen = messageListener?.(
			{ __padmonk: 'profiles-import', state: replacement },
			{
				id: 'attacker',
				url: 'https://attacker.example/options.html',
				frameId: 0,
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'Unauthorized profiles import' });
		expect(finishLocalSet).toBeUndefined();
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(true);
	});

	it.each([
		{
			frameId: 1,
			tab: { id: 7 },
			url: 'chrome-extension://test/src/options/index.html',
			id: 'test',
		},
		{ frameId: 0, url: 'chrome-extension://test/src/popup/index.html', id: 'test' },
		{ frameId: 0, url: 'chrome-extension://other/src/options/index.html', id: 'test' },
		{ frameId: 0, url: 'https://test/src/options/index.html', id: 'test' },
	])('rejects subframe/wrong pathname/origin Options sender %#', async (sender) => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'profiles-import', state: normalizeProfilesState(undefined) },
			sender as chrome.runtime.MessageSender,
			sendResponse,
		);
		expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'Unauthorized profiles import' });
		expect(finishLocalSet).toBeUndefined();
	});

	it.each([
		{
			// Chrome sets frameId only when tab is present; extension-page sender has neither.
			url: 'chrome-extension://test/src/options/index.html#/settings',
		},
		{ url: 'chrome-extension://test/src/options/index.html#/mapping' },
		{
			url: 'chrome-extension://test/src/options/index.html?source=popup#/mapping',
			tab: { id: 7 },
			frameId: 0,
		},
	])('accepts top-level Options hash route %# after persistence', async (sender) => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const replacement = normalizeProfilesState({ globals: { enabled: false } });

		const keepChannelOpen = messageListener?.(
			{ __padmonk: 'profiles-import', state: replacement },
			{
				id: 'test',
				documentId: 'options-document',
				...sender,
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		expect(sendResponse).not.toHaveBeenCalled();
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(false);
	});

	it('relays one atomic profile save and ACKs only after its single persistence', async () => {
		const initial = localStore.profiles as ProfilesState;
		const profile = initial.profiles[0];
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();

		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'save-profile',
					id: profile.id,
					patch: { sensitivity: 0.02 },
					delta: { KeyQ: { t: 'b', i: 0 } },
				},
			},
			optionsSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		expect(sendResponse).not.toHaveBeenCalled();
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
		expect((localStore.profiles as ProfilesState).profiles[0]).toMatchObject({ sensitivity: 0.02 });
		expect((localStore.profiles as ProfilesState).profiles[0].bindings.KeyQ).toEqual({
			t: 'b',
			i: 0,
		});
	});

	it('allows destructive game removal only from Options', async () => {
		const productId = '9N872NBW5XG5';
		const state = localStore.profiles as ProfilesState;
		state.seenGames[productId] = { name: 'Call of Duty', slug: 'call-of-duty', lastSeen: 1 };
		state.gameDefaults[productId] = state.profiles[0].id;
		await import('../src/background/service-worker');

		const accepted = vi.fn();
		messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'remove-seen-game', productId },
			},
			optionsSender,
			accepted,
		);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(accepted).toHaveBeenCalledWith({ ok: true });
		expect((localStore.profiles as ProfilesState).seenGames[productId]).toBeUndefined();
		expect((localStore.profiles as ProfilesState).gameDefaults[productId]).toBeUndefined();

		const command = {
			__padmonk: 'profiles-mutation',
			command: { type: 'remove-seen-game', productId },
		};
		for (const sender of [
			{ id: 'test', url: 'chrome-extension://test/src/popup/index.html' },
			contentSender,
			{ ...contentSender, frameId: 1 },
			{ id: 'attacker', url: 'https://attacker.example/' },
		]) {
			const rejected = vi.fn();
			messageListener?.(command, sender as chrome.runtime.MessageSender, rejected);
			expect(rejected).toHaveBeenCalledWith({
				ok: false,
				error: 'Unauthorized profiles mutation',
			});
		}
	});

	it('allows clear-all-game-defaults only from top-level Options', async () => {
		const state = localStore.profiles as ProfilesState;
		state.gameDefaults.GAME1 = state.profiles[0].id;
		await import('../src/background/service-worker');
		const command = {
			__padmonk: 'profiles-mutation',
			command: { type: 'clear-all-game-defaults' },
		};

		const accepted = vi.fn();
		messageListener?.(command, optionsSender, accepted);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(accepted).toHaveBeenCalledWith({ ok: true });
		expect((localStore.profiles as ProfilesState).gameDefaults).toEqual({});

		for (const sender of [
			{ id: 'test', url: 'chrome-extension://test/src/popup/index.html' },
			contentSender,
			{ ...optionsSender, tab: { id: 7 }, frameId: 1 },
			{ id: 'attacker', url: 'https://attacker.example/' },
		]) {
			const rejected = vi.fn();
			messageListener?.(command, sender as chrome.runtime.MessageSender, rejected);
			expect(rejected).toHaveBeenCalledWith({
				ok: false,
				error: 'Unauthorized profiles mutation',
			});
		}
	});

	it('ACKs durable removal before slow refresh-tab cleanup, then returns cancellation result', async () => {
		const productId = '9N872NBW5XG5';
		const state = localStore.profiles as ProfilesState;
		state.seenGames[productId] = {
			name: 'Call of Duty',
			slug: 'call-of-duty',
			lastSeen: 1,
			surface: 'xbox-play',
		};
		let finishTabRemove!: () => void;
		(chrome.tabs.remove as ReturnType<typeof vi.fn>).mockImplementationOnce(
			(_tabId: number, callback: () => void) => {
				finishTabRemove = callback;
			},
		);
		await import('../src/background/service-worker');

		const refresh = vi.fn();
		messageListener?.({ __padmonk: 'refresh-game-metadata', productId }, optionsSender, refresh);
		await flushMicrotasks();
		expect(chrome.tabs.create).toHaveBeenCalledOnce();

		const removed = vi.fn();
		messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'remove-seen-game', productId },
			},
			optionsSender,
			removed,
		);
		await flushMicrotasks();
		expect(removed).not.toHaveBeenCalled();
		expect(chrome.tabs.remove).not.toHaveBeenCalled();
		expect(refresh).not.toHaveBeenCalled();

		finishLocalSet?.();
		await flushMicrotasks();
		expect(removed).toHaveBeenCalledTimes(1);
		expect(removed).toHaveBeenCalledWith({ ok: true });
		expect((localStore.profiles as ProfilesState).revision).toBe(1);
		expect(chrome.tabs.remove).toHaveBeenCalledWith(41, expect.any(Function));
		expect(refresh).not.toHaveBeenCalled();

		finishTabRemove();
		await flushMicrotasks();
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(refresh).toHaveBeenCalledWith({ status: 'failed', message: 'Refresh cancelled' });
	});

	it('rejects hostile or cross-game content mutation routes before storage writes', async () => {
		await import('../src/background/service-worker');
		const profileId = (localStore.profiles as ProfilesState).profiles[0].id;
		const hostileResponse = vi.fn();
		const hostile = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'update-globals', patch: { enabled: false } },
			},
			{
				id: 'test',
				tab: { id: 8 },
				frameId: 0,
				url: 'https://attacker.example/stream/9NCJSXWZTP88/halo',
			} as chrome.runtime.MessageSender,
			hostileResponse,
		);
		expect(hostile).toBe(true);
		expect(hostileResponse).toHaveBeenCalledWith({
			ok: false,
			error: 'Unauthorized profiles mutation',
		});

		const mismatchResponse = vi.fn();
		const mismatch = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'set-game-default',
					productId: 'C17GQF31D617',
					profileId,
				},
			},
			contentSender,
			mismatchResponse,
		);
		expect(mismatch).toBe(true);
		expect(mismatchResponse).toHaveBeenCalledWith({
			ok: false,
			error: 'Unauthorized profiles mutation',
		});
		expect(finishLocalSet).toBeUndefined();
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(true);
	});

	it('authorizes observe-seen-game on declared legacy xbox/cloud/play launch route', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const launchUrl = 'https://www.xbox.com/en-US/xbox/cloud/play/launch/9N872NBW5XG5/call-of-duty';
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'observe-seen-game',
					productId: '9N872NBW5XG5',
					observation: { name: 'Call of Duty', touchLastSeen: true },
				},
			},
			{
				id: 'test',
				tab: { id: 7, url: launchUrl },
				frameId: 0,
				url: launchUrl,
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
		expect((localStore.profiles as ProfilesState).seenGames['9N872NBW5XG5']?.name).toBe(
			'Call of Duty',
		);
	});

	it('accepts Fortnite metadata mutation when sender URL is the exact launch route', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const fortniteUrl = 'https://www.xbox.com/en-US/play/launch/fortnite/BT5P2X999VH2';
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'observe-seen-game',
					productId: 'BT5P2X999VH2',
					observation: { name: 'Fortnite', touchLastSeen: true },
				},
			},
			{
				id: 'test',
				tab: { id: 7, url: fortniteUrl },
				frameId: 0,
				url: fortniteUrl,
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
		expect((localStore.profiles as ProfilesState).seenGames.BT5P2X999VH2?.name).toBe('Fortnite');
	});

	it('falls back to a valid frame URL when top-tab URL metadata is malformed', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const fortniteUrl = 'https://www.xbox.com/en-US/play/launch/fortnite/BT5P2X999VH2';
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'observe-seen-game',
					productId: 'BT5P2X999VH2',
					observation: { name: 'Fortnite', touchLastSeen: true },
				},
			},
			{
				id: 'test',
				tab: { id: 7, url: 'not a valid URL' },
				frameId: 0,
				url: fortniteUrl,
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
	});

	it('uses current top-tab URL to authorize an Xbox SPA game mutation', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'observe-seen-game',
					productId: 'BT5P2X999VH2',
					observation: { name: 'Fortnite', touchLastSeen: true },
				},
			},
			{
				id: 'test',
				tab: {
					id: 7,
					url: 'https://www.xbox.com/en-US/play/launch/fortnite/BT5P2X999VH2',
				},
				frameId: 0,
				url: 'https://www.xbox.com/en-US/play',
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
	});

	it('does not lend the top-tab game context to a child frame', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: {
					type: 'observe-seen-game',
					productId: 'BT5P2X999VH2',
					observation: { name: 'Fortnite', touchLastSeen: true },
				},
			},
			{
				id: 'test',
				tab: {
					id: 7,
					url: 'https://www.xbox.com/en-US/play/launch/fortnite/BT5P2X999VH2',
				},
				frameId: 3,
				url: 'https://www.xbox.com/en-US/play',
			} as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		expect(sendResponse).toHaveBeenCalledWith({
			ok: false,
			error: 'Unauthorized profiles mutation',
		});
		expect(finishLocalSet).toBeUndefined();
	});

	it('accepts a declared-surface content relay from a matched subframe', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'update-globals', patch: { enabled: false } },
			},
			{ ...contentSender, frameId: 3 } as chrome.runtime.MessageSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(false);
	});

	it('returns literal true and responds only after mutation persistence finishes', async () => {
		await import('../src/background/service-worker');
		expect(messageListener).toBeTypeOf('function');

		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{
				__padmonk: 'profiles-mutation',
				command: { type: 'update-globals', patch: { enabled: false } },
			},
			contentSender,
			sendResponse,
		);

		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(finishLocalSet).toBeTypeOf('function');
		expect(sendResponse).not.toHaveBeenCalled();

		finishLocalSet?.();
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true });
		expect((localStore.profiles as ProfilesState).globals.enabled).toBe(false);
	});

	it('returns queued durable authority only to authorized senders', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		const keepChannelOpen = messageListener?.(
			{ __padmonk: 'profiles-read' },
			optionsSender,
			sendResponse,
		);
		expect(keepChannelOpen).toBe(true);
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ ok: true, state: localStore.profiles });
	});

	it('rejects unauthorized durable authority reads', async () => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'profiles-read' },
			{ id: 'attacker', url: 'https://attacker.example/' } as chrome.runtime.MessageSender,
			sendResponse,
		);
		expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'Unauthorized profiles read' });
	});

	it.each([
		'https://www.xbox.com/play',
		'https://www.xbox.com/en-US/play/launch/9NCJSXWZTP88/halo',
		'https://play.xbox.com/stream/9NCJSXWZTP88/halo',
		'https://www.gamepad-tester.com/',
		'https://gamepad-tester.com/',
		'https://hardwaretester.com/gamepad',
	])('accepts every declared Xbox/tester frame: %s', async (url) => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'whoami' },
			{ id: 'test', tab: { id: 7 }, frameId: 3, url } as chrome.runtime.MessageSender,
			sendResponse,
		);
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ tabId: 7, frameId: 3 });
	});

	it.each([
		'https://www.xbox.com/store',
		'https://hardwaretester.com/',
		'https://attacker.example/gamepad',
		'http://gamepad-tester.com/',
	])('rejects undeclared content frame: %s', async (url) => {
		await import('../src/background/service-worker');
		const sendResponse = vi.fn();
		messageListener?.(
			{ __padmonk: 'whoami' },
			{ id: 'test', tab: { id: 7 }, frameId: 3, url } as chrome.runtime.MessageSender,
			sendResponse,
		);
		await flushMicrotasks();
		expect(sendResponse).toHaveBeenCalledWith({ tabId: null, frameId: null });
	});

	it('gates Options refresh until startup stale-marker cleanup snapshot completes', async () => {
		let releaseCleanupSnapshot!: () => void;
		const chromeSession = (
			globalThis as unknown as {
				chrome: {
					storage: { session: { get: (keys: unknown, callback: (items: Store) => void) => void } };
				};
			}
		).chrome.storage.session;
		chromeSession.get = vi.fn((_keys: unknown, callback: (items: Store) => void) => {
			releaseCleanupSnapshot = () => callback({});
		});
		(localStore.profiles as ProfilesState).seenGames['9N872NBW5XG5'] = {
			name: 'Call of Duty',
			slug: 'call-of-duty',
			lastSeen: 1,
			surface: 'xbox-play',
		};
		await import('../src/background/service-worker');
		const response = vi.fn();
		messageListener?.(
			{ __padmonk: 'refresh-game-metadata', productId: '9N872NBW5XG5' },
			optionsSender,
			response,
		);
		await flushMicrotasks();
		expect(chrome.tabs.create).not.toHaveBeenCalled();
		releaseCleanupSnapshot();
		await flushMicrotasks();
		expect(chrome.tabs.create).toHaveBeenCalledOnce();
	});

	it('fails refresh after stale-marker snapshot failure and retries cleanup on next request', async () => {
		(localStore.profiles as ProfilesState).seenGames['9N872NBW5XG5'] = {
			name: 'Call of Duty',
			slug: 'call-of-duty',
			lastSeen: 1,
			surface: 'xbox-play',
		};
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		sessionGet.mockImplementationOnce(() => {
			throw new Error('session snapshot unavailable');
		});
		sessionGet.mockImplementationOnce(() => {
			throw new Error('session snapshot unavailable');
		});
		await import('../src/background/service-worker');
		await flushMicrotasks();
		const blocked = vi.fn();
		messageListener?.(
			{ __padmonk: 'refresh-game-metadata', productId: '9N872NBW5XG5' },
			optionsSender,
			blocked,
		);
		await flushMicrotasks();
		expect(blocked).toHaveBeenCalledWith({
			status: 'failed',
			message: 'session snapshot unavailable',
		});
		expect(chrome.tabs.create).not.toHaveBeenCalled();

		const retried = vi.fn();
		messageListener?.(
			{ __padmonk: 'refresh-game-metadata', productId: '9N872NBW5XG5' },
			optionsSender,
			retried,
		);
		await flushMicrotasks();
		expect(chrome.tabs.create).toHaveBeenCalledOnce();
		warn.mockRestore();
	});

	it('allows refresh only from Options and exposes refresh context only to its top frame', async () => {
		await import('../src/background/service-worker');
		const unauthorized = vi.fn();
		messageListener?.(
			{ __padmonk: 'refresh-game-metadata', productId: '9N872NBW5XG5' },
			{
				id: 'test',
				url: 'chrome-extension://test/src/popup/index.html',
			} as chrome.runtime.MessageSender,
			unauthorized,
		);
		expect(unauthorized).toHaveBeenCalledWith({
			status: 'failed',
			message: 'Unauthorized refresh sender',
		});

		(localStore.profiles as ProfilesState).seenGames['9N872NBW5XG5'] = {
			name: 'Call of Duty',
			slug: 'call-of-duty',
			lastSeen: 1,
			surface: 'xbox-play',
		};
		const accepted = vi.fn();
		const open = messageListener?.(
			{ __padmonk: 'refresh-game-metadata', productId: '9n872nbw5xg5' },
			optionsSender,
			accepted,
		);
		expect(open).toBe(true);
		await flushMicrotasks();

		const top = vi.fn();
		messageListener?.(
			{ __padmonk: 'whoami' },
			{
				id: 'test',
				tab: { id: 41, url: 'https://www.xbox.com/en-US/play/games/call-of-duty/9N872NBW5XG5' },
				frameId: 0,
				url: 'https://www.xbox.com/en-US/play/games/call-of-duty/9N872NBW5XG5',
			} as chrome.runtime.MessageSender,
			top,
		);
		await flushMicrotasks();
		expect(top).toHaveBeenCalledWith({
			tabId: 41,
			frameId: 0,
			refresh: {
				jobId: expect.any(String),
				productId: '9N872NBW5XG5',
				attemptSurface: 'xbox-play',
			},
		});

		const child = vi.fn();
		messageListener?.(
			{ __padmonk: 'whoami' },
			{
				id: 'test',
				tab: { id: 41, url: 'https://www.xbox.com/en-US/play/games/call-of-duty/9N872NBW5XG5' },
				frameId: 1,
				url: 'https://www.xbox.com/en-US/play/games/call-of-duty/9N872NBW5XG5',
			} as chrome.runtime.MessageSender,
			child,
		);
		await flushMicrotasks();
		expect(child).toHaveBeenCalledWith({ tabId: 41, frameId: 1 });
	});

	it('whoami waits for pending setSessionAccessLevel and still responds if it rejects', async () => {
		let resolveAccess!: () => void;
		sessionSetAccessLevel.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resolveAccess = resolve;
				}),
		);
		await import('../src/background/service-worker');

		const pendingReply = vi.fn();
		expect(messageListener?.({ __padmonk: 'whoami' }, contentSender, pendingReply)).toBe(true);
		await flushMicrotasks();
		expect(pendingReply).not.toHaveBeenCalled();

		resolveAccess();
		await flushMicrotasks();
		expect(pendingReply).toHaveBeenCalledWith({ tabId: 7, frameId: 0 });

		// Even if setSessionAccessLevel rejects on startup, whoami must still respond cleanly.
		vi.resetModules();
		installChrome(normalizeProfilesState(undefined));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		sessionSetAccessLevel.mockRejectedValueOnce(new Error('access denied'));
		await import('../src/background/service-worker');
		const rejectedReply = vi.fn();
		messageListener?.({ __padmonk: 'whoami' }, contentSender, rejectedReply);
		await flushMicrotasks();
		expect(rejectedReply).toHaveBeenCalledWith({ tabId: 7, frameId: 0 });
		warn.mockRestore();
	});

	it('skips session cleanup on unrelated closed tabs while cleaning known and pre-restart tabs', async () => {
		sessionStore['tab:99:frame:0'] = {
			productId: null,
			slug: null,
			profileId: 'p1',
			documentToken: 'tok-99',
			explicit: false,
		};
		await import('../src/background/service-worker');
		await flushMicrotasks();

		// Register tab 7 via whoami and tab 12 via onTabProfileChanged.
		const whoamiReply = vi.fn();
		messageListener?.({ __padmonk: 'whoami' }, contentSender, whoamiReply);
		await flushMicrotasks();
		expect(whoamiReply).toHaveBeenCalledWith({ tabId: 7, frameId: 0 });

		sessionStore['tab:7:frame:0'] = {
			productId: null,
			slug: null,
			profileId: 'p1',
			documentToken: 'tok-7',
			explicit: false,
		};
		sessionStore['tab:12:frame:0'] = {
			productId: null,
			slug: null,
			profileId: 'p1',
			documentToken: 'tok-12',
			explicit: false,
		};
		for (const listener of storageChangeListeners) {
			listener({ 'tab:12:frame:0': { newValue: sessionStore['tab:12:frame:0'] } }, 'session');
		}

		sessionGet.mockClear();

		// Closing known tabs 7 and 12 clears their keys directly via clearTabProfiles (1 get each).
		tabRemovedListener?.(7);
		await flushMicrotasks();
		expect(sessionStore['tab:7:frame:0']).toBeUndefined();
		expect(sessionGet).toHaveBeenCalledTimes(1);

		tabRemovedListener?.(12);
		await flushMicrotasks();
		expect(sessionStore['tab:12:frame:0']).toBeUndefined();
		expect(sessionGet).toHaveBeenCalledTimes(2);

		// First unknown tab triggers one-time lazy seed and cleans up pre-restart tab 99.
		tabRemovedListener?.(500);
		await flushMicrotasks();
		expect(sessionGet).toHaveBeenCalledTimes(3);

		// Subsequent unrelated tab closures perform zero session reads.
		tabRemovedListener?.(501);
		tabRemovedListener?.(502);
		await flushMicrotasks();
		expect(sessionGet).toHaveBeenCalledTimes(3);

		// Pre-restart tab 99 was seeded and gets cleaned up on removal.
		tabRemovedListener?.(99);
		await flushMicrotasks();
		expect(sessionStore['tab:99:frame:0']).toBeUndefined();
		expect(sessionGet).toHaveBeenCalledTimes(4);
	});
});
