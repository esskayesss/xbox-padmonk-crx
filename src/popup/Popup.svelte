<script lang="ts">
	// Popup command deck: quick power state + aim tuning. Persists through the
	// profiles store; external edits live-refresh through onProfilesChanged. The
	// display Config is projected from active profile plus global settings.
	import { onMount } from 'svelte';
	import {
		AIM_CONTROLS,
		aimConfigValue,
		aimDisplayFill,
		aimDisplayValue,
	} from '../core/aim-settings';
	import { comboLabel } from '../core/combos';
	import { DEFAULT_CONFIG } from '../core/config';
	import { m, t as translate } from '../core/i18n';
	import {
		normalizeProfilesState,
		projectProfileConfig,
		resolveProfileId,
		updateGlobals,
		updateProfile,
		type Globals,
		type ProfilePatch,
		type ProfilesState,
		type TabProfile,
	} from '../core/profiles';
	import { mutateProfiles, readProfilesAuthority } from '../shared/profiles-mutation-client';
	import { CoalescedMutationDispatcher } from './coalesced-mutation-dispatch';
	import { registerPopupFlushLifecycle } from './flush-on-lifecycle';
	import { dispatchImmediately } from './immediate-mutation-dispatch';
	import {
		onProfilesChanged,
		onTabProfileChanged,
		readTabProfile,
	} from '../shared/profiles-storage';
	import {
		cancelPendingSliderPatchesForProfile,
		pruneDeletedPendingSliderPatches,
		reapplyLiveProfilePatches,
		resolveLiveProfileId,
		type QueuedProfilePatch,
	} from './pending-patches';
	import {
		GET_DIAGNOSTICS,
		formatDiagnosticsReport,
		parseTabDiagnosticsSnapshot,
		type FallbackDiagnosticsSnapshot,
	} from '../shared/diagnostics';
	import { subscribeKeyboardLayout } from '../shared/keyboard-layout';

	const TOGGLES = [
		{ key: 'invertY', label: 'popup_toggle_invert_label', hint: 'popup_toggle_invert_hint' },
		{ key: 'lockPointerOnClick', label: 'popup_toggle_lock_label', hint: 'popup_toggle_lock_hint' },
	] as const;

	const GITHUB_SPONSORS_URL =
		'https://redirects.esskayesss.dev/sponsor-github?utm_source=padmonk-ext&utm_medium=popup&utm_campaign=support&skip';
	const BUY_ME_COFFEE_URL =
		'https://redirects.esskayesss.dev/sponsor-coffee?utm_source=padmonk-ext&utm_medium=popup&utm_campaign=support&skip';
	const BUG_REPORT_URL =
		'https://redirects.esskayesss.dev/padmonk-issues?utm_source=padmonk-ext&utm_medium=popup&utm_campaign=bug-report&skip';

	let pstate = $state<ProfilesState>(normalizeProfilesState(undefined));
	let activeProfileId = $state<string>('');
	let ready = $state(false);
	let activeTabId = $state<number | null>(null);
	let layoutMap = $state<ReadonlyMap<string, string> | undefined>(undefined);
	let diagnosticsState = $state<'idle' | 'copied' | 'failed'>('idle');
	let diagnosticsTimer: ReturnType<typeof setTimeout> | null = null;
	let resetConfirmOpen = $state(false);
	type PersistenceQueue = 'profile' | 'globals';
	let persistenceErrors = $state({
		profile: null as string | null,
		globals: null as string | null,
	});
	const persistenceError = $derived(persistenceErrors.profile ?? persistenceErrors.globals);
	function recordPersistenceError(queue: PersistenceQueue, error: string | null): void {
		persistenceErrors =
			queue === 'profile'
				? { profile: error, globals: persistenceErrors.globals }
				: { profile: persistenceErrors.profile, globals: error };
	}
	// Every emitted mutation starts immediately. Slider values may wait briefly in
	// this bounded coalescer; worker remains sole serialization owner.
	let inFlightProfilePatches: QueuedProfilePatch[] = [];
	let inFlightGlobalsPatches: Partial<Globals>[] = [];
	const pendingSliderPatches = new Map<string, QueuedProfilePatch>();
	const sliderDispatcher = new CoalescedMutationDispatcher<string, QueuedProfilePatch>(
		(key, entry) => {
			if (pendingSliderPatches.get(key) === entry) pendingSliderPatches.delete(key);
			startProfilePatch(entry);
		},
	);

	const config = $derived(
		projectProfileConfig(pstate, activeProfileId || resolveProfileId(pstate, null, null)),
	);
	const activeProfileName = $derived(
		(pstate.profiles.find((p) => p.id === activeProfileId) ?? pstate.profiles[0]).name,
	);
	const toggleLabel = $derived(comboLabel(config.toggleCombo, config.locale, layoutMap));
	const helpLabel = $derived(comboLabel(config.helpCombo, config.locale, layoutMap));
	// Popup only owns shared durable preference; runtime suppression remains
	// document-local, so never present this as current tab effective status.
	const stateLabel = $derived(
		config.enabled
			? m.popup_preference_enabled({}, { locale: config.locale })
			: m.popup_preference_disabled({}, { locale: config.locale }),
	);

	onMount(() => {
		// Register before any async setup: popup teardown does not guarantee Svelte cleanup.
		const removeLifecycleFlush = registerPopupFlushLifecycle(() => sliderDispatcher.flushAll());
		void (async () => {
			try {
				const state = await readProfilesAuthority();
				adoptAuthority(state);
				let sessionProfileId: string | null = null;
				try {
					const tabs = await chrome.tabs?.query?.({ active: true, currentWindow: true });
					activeTabId = tabs?.[0]?.id ?? null;
					if (activeTabId != null) {
						sessionProfileId = (await readTabProfile(activeTabId, 0))?.profileId ?? null;
					}
				} catch (error) {
					console.error('padmonk: popup tab resolution failed:', error);
				}
				activeProfileId = resolveProfileId(state, null, sessionProfileId);
				ready = true; // no control can queue before target identity is final.
			} catch (error) {
				recordPersistenceError('globals', error instanceof Error ? error.message : String(error));
				console.error('padmonk: popup initialization failed:', error);
			}
		})();
		const unsubLayout = subscribeKeyboardLayout((map) => {
			layoutMap = map;
		});
		const unsub = onProfilesChanged(adoptAuthority);
		const unsubTab = onTabProfileChanged((tabId, frameId, tab) => {
			if (tabId !== activeTabId || frameId !== 0) return;
			applyTopFrameProfile(tab);
		});
		const onKeyDown = (event: KeyboardEvent): void => {
			if (event.key === 'Escape' && resetConfirmOpen) {
				event.preventDefault();
				resetConfirmOpen = false;
			}
		};
		window.addEventListener('keydown', onKeyDown);
		return () => {
			window.removeEventListener('keydown', onKeyDown);
			removeLifecycleFlush();
			unsubLayout();
			unsub();
			unsubTab();
			if (diagnosticsTimer) clearTimeout(diagnosticsTimer);
			// Cleanup supports tests and non-browser teardown; lifecycle handlers are production path.
			sliderDispatcher.flushAll();
		};
	});

	function adoptAuthority(state: ProfilesState): void {
		if (state.revision < pstate.revision) return;
		pstate = applyPendingPatches(state);
	}

	function applyPendingPatches(state: ProfilesState): ProfilesState {
		const prevProfileId = activeProfileId;
		activeProfileId = resolveLiveProfileId(state, activeProfileId);
		if (prevProfileId !== activeProfileId) resetConfirmOpen = false;
		const profiles = reapplyLiveProfilePatches(state, inFlightProfilePatches);
		inFlightProfilePatches = profiles.patches;
		const droppedSliders = pruneDeletedPendingSliderPatches(
			state,
			pendingSliderPatches,
			sliderDispatcher,
		);
		const firstDropped = profiles.dropped[0] ?? droppedSliders[0];
		if (firstDropped) {
			recordPersistenceError(
				'profile',
				`Profile ${firstDropped.profileId} was deleted; its pending change was dropped.`,
			);
		}
		const withGlobals = inFlightGlobalsPatches.reduce(updateGlobals, profiles.state);
		return [...pendingSliderPatches.values()].reduce(
			(state, entry) => updateProfile(state, entry.profileId, entry.patch),
			withGlobals,
		);
	}

	function applyTopFrameProfile(tab: TabProfile | null): void {
		const nextProfileId = resolveProfileId(pstate, null, tab?.profileId ?? null);
		if (nextProfileId !== activeProfileId) resetConfirmOpen = false;
		activeProfileId = nextProfileId;
		// Reapply handed-off patches against live profiles; deleted targets drop.
		pstate = applyPendingPatches(pstate);
	}

	async function reloadAuthority(): Promise<void> {
		try {
			adoptAuthority(await readProfilesAuthority());
		} catch (error) {
			console.error('padmonk: popup profiles reload failed:', error);
		}
	}

	/** Start one profile mutation without waiting for other requests. */
	function startProfilePatch(entry: QueuedProfilePatch): void {
		inFlightProfilePatches = [...inFlightProfilePatches, entry];
		dispatchImmediately(
			mutateProfiles,
			{ type: 'update-profile', id: entry.profileId, patch: entry.patch },
			(response) => void settleProfilePatch(entry, response),
		);
	}

	/** Optimistically patch resolved profile and synchronously hand mutation to worker. */
	function queueProfilePatch(patch: ProfilePatch): void {
		if (!ready) return;
		activeProfileId = resolveLiveProfileId(pstate, activeProfileId);
		const entry = { profileId: activeProfileId, patch };
		pstate = updateProfile(pstate, entry.profileId, patch);
		startProfilePatch(entry);
	}

	async function settleProfilePatch(
		entry: QueuedProfilePatch,
		response: Awaited<ReturnType<typeof mutateProfiles>>,
	): Promise<void> {
		inFlightProfilePatches = inFlightProfilePatches.filter((pending) => pending !== entry);
		if (!response.ok) {
			recordPersistenceError('profile', response.error);
			await reloadAuthority();
			return;
		}
		recordPersistenceError('profile', null);
	}

	function queueGlobalsPatch(patch: Partial<Globals>): void {
		if (!ready) return;
		pstate = updateGlobals(pstate, patch);
		inFlightGlobalsPatches = [...inFlightGlobalsPatches, patch];
		dispatchImmediately(
			mutateProfiles,
			{ type: 'update-globals', patch },
			(response) => void settleGlobalsPatch(patch, response),
		);
	}

	async function settleGlobalsPatch(
		patch: Partial<Globals>,
		response: Awaited<ReturnType<typeof mutateProfiles>>,
	): Promise<void> {
		inFlightGlobalsPatches = inFlightGlobalsPatches.filter((pending) => pending !== patch);
		if (!response.ok) {
			recordPersistenceError('globals', response.error);
			await reloadAuthority();
			return;
		}
		recordPersistenceError('globals', null);
	}

	function setNumber(key: (typeof AIM_CONTROLS)[number]['key'], raw: string): void {
		resetConfirmOpen = false;
		queueProfilePatch({ [key]: aimConfigValue(key, raw) });
	}

	/** Keep slider UI live on input, emit at most one trailing patch every 80ms. */
	function setSliderNumber(
		key: (typeof AIM_CONTROLS)[number]['key'],
		raw: string,
		terminal = false,
	): void {
		if (!ready) return;
		resetConfirmOpen = false;
		const value = aimConfigValue(key, raw);
		activeProfileId = resolveLiveProfileId(pstate, activeProfileId);
		const group = `${activeProfileId}:${key}`;
		if (config[key] !== value) {
			const entry = { profileId: activeProfileId, patch: { [key]: value } };
			pstate = updateProfile(pstate, entry.profileId, entry.patch);
			pendingSliderPatches.set(group, entry);
			sliderDispatcher.schedule(group, entry);
		}
		if (terminal) sliderDispatcher.flush(group);
	}

	function setBool(
		key: 'enabled' | 'showHud' | 'invertY' | 'lockPointerOnClick',
		value: boolean,
	): void {
		if (key === 'enabled') queueGlobalsPatch({ enabled: value });
		else if (key === 'showHud') queueGlobalsPatch({ showHud: value });
		else queueProfilePatch({ [key]: value });
	}

	async function writeClipboardText(text: string): Promise<boolean> {
		try {
			if (navigator.clipboard?.writeText) {
				await navigator.clipboard.writeText(text);
				return true;
			}
		} catch {
			/* fall back to execCommand below */
		}
		try {
			const textarea = document.createElement('textarea');
			textarea.value = text;
			textarea.setAttribute('readonly', 'true');
			textarea.style.position = 'fixed';
			textarea.style.opacity = '0';
			document.body.appendChild(textarea);
			textarea.select();
			const ok = document.execCommand('copy');
			textarea.remove();
			return ok;
		} catch {
			return false;
		}
	}

	function setDiagnosticsFeedback(next: 'copied' | 'failed'): void {
		diagnosticsState = next;
		if (diagnosticsTimer) clearTimeout(diagnosticsTimer);
		diagnosticsTimer = setTimeout(() => {
			diagnosticsState = 'idle';
			diagnosticsTimer = null;
		}, 1800);
	}

	async function copyDiagnostics(): Promise<void> {
		let tabSnapshot = null;
		if (activeTabId != null) {
			try {
				const raw = await Promise.race([
					chrome.tabs?.sendMessage?.(activeTabId, { __padmonk: GET_DIAGNOSTICS }, { frameId: 0 }),
					new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 800)),
				]);
				tabSnapshot = parseTabDiagnosticsSnapshot(raw);
			} catch {
				tabSnapshot = null;
			}
		}

		let extensionVersion = 'unknown';
		try {
			extensionVersion = chrome.runtime?.getManifest?.().version ?? 'unknown';
		} catch {
			extensionVersion = 'unknown';
		}

		const report =
			tabSnapshot ??
			({
				matchedTab: false,
				extensionVersion,
				activeProfileName,
				durableEnabled: config.enabled,
				showHud: config.showHud,
				lockPointerOnClick: config.lockPointerOnClick,
				locale: config.locale,
				toggleCombo: comboLabel(config.toggleCombo, 'en', layoutMap),
				helpCombo: comboLabel(config.helpCombo, 'en', layoutMap),
				profileCount: pstate.profiles.length,
				note: 'Active tab is not a matched Xbox/tester surface or content bridge did not reply.',
			} satisfies FallbackDiagnosticsSnapshot);

		const ok = await writeClipboardText(formatDiagnosticsReport(report));
		setDiagnosticsFeedback(ok ? 'copied' : 'failed');
	}

	function requestResetSliders(): void {
		if (!ready) return;
		resetConfirmOpen = true;
	}

	function cancelResetSliders(): void {
		resetConfirmOpen = false;
	}

	function confirmResetSliders(): void {
		if (!ready) return;
		resetConfirmOpen = false;
		activeProfileId = resolveLiveProfileId(pstate, activeProfileId);
		cancelPendingSliderPatchesForProfile(pendingSliderPatches, sliderDispatcher, activeProfileId);
		queueProfilePatch({
			sensitivity: DEFAULT_CONFIG.sensitivity,
			smoothing: DEFAULT_CONFIG.smoothing,
			aimMin: DEFAULT_CONFIG.aimMin,
			aimCurve: DEFAULT_CONFIG.aimCurve,
		});
	}

	function openOptions(): void {
		chrome.runtime.openOptionsPage();
	}

	function openUrl(url: string): void {
		chrome.tabs?.create?.({ url });
	}
</script>

<main
	class="bg-pad-bg text-pad-text w-70 select-none overflow-hidden p-2 font-sans text-sm leading-tight"
>
	{#if persistenceError}
		<p role="alert" class="text-pad-danger mb-2 text-xs">⚠ {persistenceError}</p>
	{/if}
	<section class="pad-panel-bg border-pad-accent/40 rounded-md border p-3">
		<header class="flex items-center justify-between gap-2">
			<div>
				<div class="text-xl font-semibold tracking-wide uppercase">padmonk</div>
				<div class="text-pad-muted text-2xs tracking-wide">
					{m.popup_tuning({ name: activeProfileName }, { locale: config.locale })}
				</div>
			</div>
			<span
				class="rounded-sm border px-2 py-0.5 text-2xs tracking-widest uppercase"
				class:border-pad-accent={config.enabled}
				class:border-pad-border={!config.enabled}
				class:text-pad-accent={config.enabled}
				class:text-pad-muted={!config.enabled}
			>
				{stateLabel}
			</span>
		</header>

		<div class="mt-3 grid grid-cols-2 gap-2">
			<label
				class="pad-surface flex cursor-pointer flex-col items-center justify-center gap-1 rounded-sm border p-2 text-center"
			>
				<span class="text-pad-text text-xs font-semibold leading-tight"
					>{m.popup_enabled({}, { locale: config.locale })}</span
				>
				<input
					type="checkbox"
					class="accent-pad-accent"
					checked={config.enabled}
					disabled={!ready}
					onchange={(e) => setBool('enabled', e.currentTarget.checked)}
				/>
			</label>
			<label
				class="pad-surface flex cursor-pointer flex-col items-center justify-center gap-1 rounded-sm border p-2 text-center"
			>
				<span class="text-pad-text text-xs font-semibold leading-tight"
					>{m.popup_show_hud({}, { locale: config.locale })}</span
				>
				<input
					type="checkbox"
					class="accent-pad-accent"
					checked={config.showHud}
					disabled={!ready}
					onchange={(e) => setBool('showHud', e.currentTarget.checked)}
				/>
			</label>
			{#each TOGGLES as t (t.key)}
				<label
					class="pad-surface flex cursor-pointer flex-col items-center justify-center gap-1 rounded-sm border p-2 text-center"
				>
					<span class="text-pad-text text-xs font-semibold leading-tight"
						>{translate(t.label, config.locale)}</span
					>
					<input
						type="checkbox"
						class="accent-pad-accent"
						checked={config[t.key]}
						disabled={!ready}
						onchange={(e) => setBool(t.key, e.currentTarget.checked)}
					/>
				</label>
			{/each}
		</div>
	</section>

	<section class="grid gap-2 pt-2">
		<section class="pad-surface grid gap-3 rounded-md border p-3">
			<div class="flex items-center justify-between gap-2">
				<h2 class="text-pad-accent text-xs font-semibold tracking-widest uppercase">
					{m.popup_aim_tuning({}, { locale: config.locale })}
				</h2>
				{#if !resetConfirmOpen}
					<button
						type="button"
						class="text-pad-muted hover:text-pad-accent cursor-pointer text-2xs uppercase tracking-widest"
						disabled={!ready}
						onclick={requestResetSliders}
					>
						{m.popup_reset({}, { locale: config.locale })}
					</button>
				{/if}
			</div>
			{#if resetConfirmOpen}
				<div
					role="alertdialog"
					aria-label={m.popup_reset({}, { locale: config.locale })}
					class="border-pad-border bg-pad-bg/60 flex items-center justify-between gap-2 rounded-sm border px-2 py-1.5"
				>
					<span class="text-pad-text text-2xs leading-snug">
						{m.popup_reset_confirm({}, { locale: config.locale })}
					</span>
					<div class="flex shrink-0 items-center gap-1.5">
						<button
							type="button"
							class="border-pad-border text-pad-muted hover:text-pad-text cursor-pointer rounded-sm border px-1.5 py-0.5 text-2xs font-semibold"
							onclick={cancelResetSliders}
						>
							{m.opt_conflict_cancel({}, { locale: config.locale })}
						</button>
						<button
							type="button"
							class="border-pad-danger-border text-pad-danger hover:bg-pad-danger/10 cursor-pointer rounded-sm border px-1.5 py-0.5 text-2xs font-semibold"
							disabled={!ready}
							onclick={confirmResetSliders}
						>
							{m.popup_reset({}, { locale: config.locale })}
						</button>
					</div>
				</div>
			{/if}
			{#each AIM_CONTROLS as s (s.key)}
				<div class="grid gap-1">
					<div class="flex items-baseline justify-between gap-2">
						<span>
							<label
								id={`popup-${s.key}-label`}
								for={`popup-${s.key}-range`}
								class="block text-xs font-semibold"
							>
								{translate(s.label, config.locale)}
							</label>
							<span class="text-pad-muted text-2xs uppercase tracking-wide"
								>{translate(s.hint, config.locale)}</span
							>
						</span>
						<input
							type="number"
							class="pad-number w-16 rounded-sm px-1.5 py-0.5 text-right font-mono text-xs"
							aria-label={m.aim_value_aria(
								{ label: translate(s.label, config.locale) },
								{ locale: config.locale },
							)}
							min={s.min}
							max={s.max}
							step={s.step}
							value={aimDisplayValue(config, s.key).toFixed(s.dp)}
							disabled={!ready}
							onchange={(e) => setNumber(s.key, e.currentTarget.value)}
						/>
					</div>
					<input
						id={`popup-${s.key}-range`}
						type="range"
						class="pad-range w-full"
						aria-labelledby={`popup-${s.key}-label`}
						style={`--pad-fill: ${aimDisplayFill(config, s.key)}%`}
						min={s.min}
						max={s.max}
						step={s.step}
						value={aimDisplayValue(config, s.key)}
						disabled={!ready}
						oninput={(e) => setSliderNumber(s.key, e.currentTarget.value)}
						onchange={(e) => setSliderNumber(s.key, e.currentTarget.value, true)}
						onpointerup={(e) => setSliderNumber(s.key, e.currentTarget.value, true)}
					/>
				</div>
			{/each}
		</section>

		<div class="grid grid-cols-2 gap-2">
			<button
				type="button"
				class="bg-pad-chip text-pad-text border-pad-border hover:border-pad-accent cursor-pointer rounded-sm border px-2 py-2 text-xs font-semibold"
				onclick={openOptions}
			>
				{m.popup_advanced({}, { locale: config.locale })}
			</button>
			<button
				type="button"
				class="bg-pad-chip text-pad-text border-pad-border hover:border-pad-accent cursor-pointer rounded-sm border px-2 py-2 text-xs font-semibold"
				onclick={() => chrome.tabs?.create?.({ url: 'https://hardwaretester.com/gamepad' })}
			>
				{m.popup_test_pad({}, { locale: config.locale })}
			</button>
			<button
				type="button"
				class="bg-pad-chip text-pad-text border-pad-border hover:border-pad-accent cursor-pointer rounded-sm border px-2 py-2 text-xs font-semibold"
				class:border-pad-accent={diagnosticsState === 'copied'}
				class:text-pad-accent={diagnosticsState === 'copied'}
				class:border-pad-danger-border={diagnosticsState === 'failed'}
				class:text-pad-danger={diagnosticsState === 'failed'}
				onclick={() => void copyDiagnostics()}
			>
				{diagnosticsState === 'copied'
					? m.popup_diagnostics_copied({}, { locale: config.locale })
					: diagnosticsState === 'failed'
						? m.popup_diagnostics_failed({}, { locale: config.locale })
						: m.popup_copy_diagnostics({}, { locale: config.locale })}
			</button>
			<button
				type="button"
				class="bg-pad-chip text-pad-text border-pad-border hover:border-pad-accent cursor-pointer rounded-sm border px-2 py-2 text-xs font-semibold"
				onclick={() => openUrl(BUG_REPORT_URL)}
			>
				{m.popup_report_bug({}, { locale: config.locale })}
			</button>
		</div>

		<p class="text-pad-muted text-xs leading-snug">
			<b class="text-pad-accent">{toggleLabel}</b>
			{m.popup_hint_toggle({}, { locale: config.locale })}
			<b class="text-pad-accent">{helpLabel}</b>
			{m.popup_hint_help({}, { locale: config.locale })}
		</p>

		<div class="space-y-1.5">
			<div class="grid grid-cols-2 gap-2">
				<button
					type="button"
					class="bg-pad-sponsor text-pad-sponsor-soft hover:bg-pad-sponsor-strong border-pad-sponsor/70 cursor-pointer rounded-sm border px-2 py-2 text-xs font-black tracking-wide uppercase"
					onclick={() => openUrl(GITHUB_SPONSORS_URL)}
				>
					❤ {m.popup_sponsor({}, { locale: config.locale })}
				</button>
				<button
					type="button"
					class="border-pad-coffee-border bg-pad-coffee text-pad-coffee-text hover:bg-pad-coffee-hover cursor-pointer rounded-sm border px-2 py-2 text-xs font-black tracking-wide uppercase"
					onclick={() => openUrl(BUY_ME_COFFEE_URL)}
				>
					☕ {m.popup_coffee({}, { locale: config.locale })}
				</button>
			</div>
		</div>
	</section>
</main>
