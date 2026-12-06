<script lang="ts">
	// Popup command deck: quick power state + aim tuning. Persists through the
	// profiles store; external edits live-refresh through onProfilesChanged. The
	// display Config is projected from active profile plus global settings.
	import { onMount, tick } from 'svelte';
	import {
		AIM_CONTROLS,
		aimConfigValue,
		aimDisplayFill,
		aimDisplayValue,
		type AimSettingControl,
		type AimSettingKey,
	} from '../core/aim-settings';
	import { comboLabel } from '../core/combos';
	import { DEFAULT_CONFIG } from '../core/config';
	import { resolveUnlockCombo } from '../core/fields';
	import { m, t as translate } from '../core/i18n';
	import {
		normalizeProfilesState,
		projectProfileConfig,
		resolveProfileId,
		updateGlobals,
		updateProfile,
		type Globals,
		type ProfilePatch,
		type ProfilesMutationCommand,
		type ProfilesState,
	} from '../core/profiles';
	import {
		mutateProfiles,
		readProfilesAuthority,
		type ProfilesMutationResponse,
	} from '../shared/profiles-mutation-client';
	import { CoalescedMutationDispatcher } from './coalesced-mutation-dispatch';
	import { registerPopupFlushLifecycle } from './flush-on-lifecycle';
	import { isAuthorityAdvance, onProfilesChanged } from '../shared/profiles-storage';
	import { queryTabState } from '../shared/tab-state';
	import {
		cancelPendingSliderPatch,
		cancelPendingSliderPatchesForProfile,
		pruneDeletedPendingSliderPatches,
		reapplyLiveProfilePatches,
		resolveLiveProfileId,
		sliderPatchKey,
		type QueuedProfilePatch,
	} from './pending-patches';
	import {
		GET_DIAGNOSTICS,
		formatDiagnosticsReport,
		parseTabDiagnosticsSnapshot,
		type FallbackDiagnosticsSnapshot,
	} from '../shared/diagnostics';
	import { subscribeKeyboardLayout, supportsRightControlUnlock } from '../shared/keyboard-layout';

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
	// Last committed worker authority (pstate additionally carries optimistic patches).
	let authority: ProfilesState | null = null;
	let activeProfileId = $state<string>('');
	let ready = $state(false);
	let activeTabId = $state<number | null>(null);
	let layoutMap = $state<ReadonlyMap<string, string> | undefined>(undefined);
	let diagnosticsState = $state<'idle' | 'copied' | 'failed'>('idle');
	let diagnosticsBusy = $state(false);
	let diagnosticsTimer: ReturnType<typeof setTimeout> | null = null;
	let resetConfirmOpen = $state(false);
	let resetTrigger = $state<HTMLButtonElement | undefined>();
	let resetConfirm = $state<HTMLDivElement | undefined>();
	let resetCancel = $state<HTMLButtonElement | undefined>();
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

	const liveProfileId = $derived(resolveLiveProfileId(pstate, activeProfileId));
	const config = $derived(projectProfileConfig(pstate, liveProfileId));
	const activeProfileName = $derived(
		(pstate.profiles.find((p) => p.id === liveProfileId) ?? pstate.profiles[0]).name,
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
				adoptAuthority(await readProfilesAuthority());
				let sessionProfileId: string | null = null;
				try {
					const resolved = await resolveActiveTabId();
					activeTabId = resolved;
					if (activeTabId != null) {
						// The active tab's bridge answers with its live (in-memory) pick.
						sessionProfileId = (await queryTabState(activeTabId))?.activeProfileId ?? null;
					}
				} catch (error) {
					console.error('padmonk: popup tab resolution failed:', error);
				}
				// Resolve against live pstate: authority may have advanced while awaiting the tab.
				activeProfileId = resolveProfileId(pstate, null, sessionProfileId);
				ready = true; // no control can queue before target identity is final.
			} catch (error) {
				recordPersistenceError('globals', error instanceof Error ? error.message : String(error));
				console.error('padmonk: popup initialization failed:', error);
			}
		})();
		const unsubLayout = subscribeKeyboardLayout((map) => {
			layoutMap = map;
		});
		// A storage wipe/reseed restarts revisions: adopt it unconditionally.
		const unsub = onProfilesChanged((state, info) => adoptAuthority(state, info.reset));
		const onKeyDown = (event: KeyboardEvent): void => {
			if (event.key === 'Escape' && resetConfirmOpen) {
				event.preventDefault();
				void closeResetConfirm();
			}
		};
		window.addEventListener('keydown', onKeyDown);
		return () => {
			window.removeEventListener('keydown', onKeyDown);
			removeLifecycleFlush();
			unsubLayout();
			unsub();
			if (diagnosticsTimer) clearTimeout(diagnosticsTimer);
			// Cleanup supports tests and non-browser teardown; lifecycle handlers are production path.
			sliderDispatcher.flushAll();
		};
	});

	/** Adopt committed worker authority (storage event, read, or mutation response). */
	function adoptAuthority(state: ProfilesState, force = false): void {
		if (!force && !isAuthorityAdvance(authority, state)) return;
		authority = state;
		const prevProfileId = activeProfileId;
		activeProfileId = resolveLiveProfileId(state, activeProfileId);
		if (prevProfileId !== activeProfileId) void closeResetConfirm();
		pstate = applyPendingPatches(state);
	}

	function applyPendingPatches(state: ProfilesState): ProfilesState {
		const profiles = reapplyLiveProfilePatches(state, inFlightProfilePatches);
		inFlightProfilePatches = profiles.patches;
		const droppedSliders = pruneDeletedPendingSliderPatches(
			state,
			pendingSliderPatches,
			sliderDispatcher,
		);
		if (profiles.dropped.length > 0 || droppedSliders.length > 0) {
			recordPersistenceError(
				'profile',
				m.popup_profile_deleted({}, { locale: state.globals.locale }),
			);
		}
		const withGlobals = inFlightGlobalsPatches.reduce(updateGlobals, profiles.state);
		return [...pendingSliderPatches.values()].reduce(
			(state, entry) => updateProfile(state, entry.profileId, entry.patch),
			withGlobals,
		);
	}

	async function reloadAuthority(): Promise<void> {
		try {
			adoptAuthority(await readProfilesAuthority());
		} catch (error) {
			console.error('padmonk: popup profiles reload failed:', error);
		}
	}

	/** Pin and return the mutation target, resolved against live pstate. */
	function targetProfileId(): string {
		activeProfileId = resolveLiveProfileId(pstate, activeProfileId);
		return activeProfileId;
	}

	/** Start one mutation now; worker, not popup lifetime, serializes writes. */
	function dispatch(
		queue: PersistenceQueue,
		command: ProfilesMutationCommand,
		settled: () => void,
	): void {
		const settle = (response: ProfilesMutationResponse): void => {
			settled();
			if (!response.ok) {
				recordPersistenceError(queue, response.error);
				void reloadAuthority();
				return;
			}
			recordPersistenceError(queue, null);
			adoptAuthority(response.state); // worker returns committed authority; no reread.
		};
		void mutateProfiles(command).then(settle, (error: unknown) =>
			settle({ ok: false, error: error instanceof Error ? error.message : String(error) }),
		);
	}

	/** Start one profile mutation without waiting for other requests. */
	function startProfilePatch(entry: QueuedProfilePatch): void {
		inFlightProfilePatches = [...inFlightProfilePatches, entry];
		dispatch('profile', { type: 'update-profile', id: entry.profileId, patch: entry.patch }, () => {
			inFlightProfilePatches = inFlightProfilePatches.filter((pending) => pending !== entry);
		});
	}

	/** Optimistically patch resolved profile and synchronously hand mutation to worker. */
	function queueProfilePatch(patch: ProfilePatch): void {
		if (!ready) return;
		const entry = { profileId: targetProfileId(), patch };
		pstate = updateProfile(pstate, entry.profileId, patch);
		startProfilePatch(entry);
	}

	function queueGlobalsPatch(patch: Partial<Globals>): void {
		if (!ready) return;
		pstate = updateGlobals(pstate, patch);
		inFlightGlobalsPatches = [...inFlightGlobalsPatches, patch];
		dispatch('globals', { type: 'update-globals', patch }, () => {
			inFlightGlobalsPatches = inFlightGlobalsPatches.filter((pending) => pending !== patch);
		});
	}

	/** Typed value wins: drop any trailing slider write, then show the clamped value. */
	function setNumber(control: AimSettingControl, input: HTMLInputElement): void {
		if (!ready) return;
		void closeResetConfirm();
		cancelPendingSliderPatch(
			pendingSliderPatches,
			sliderDispatcher,
			targetProfileId(),
			control.key,
		);
		queueProfilePatch({ [control.key]: aimConfigValue(control.key, input.value) });
		// An unchanged clamped value would not re-render, leaving the typed text visible.
		input.value = aimDisplayValue(config, control.key).toFixed(control.dp);
	}

	/** Keep slider UI live on input, emit at most one trailing patch every 80ms. */
	function setSliderNumber(key: AimSettingKey, raw: string, terminal = false): void {
		if (!ready) return;
		void closeResetConfirm();
		const value = aimConfigValue(key, raw);
		const profileId = targetProfileId();
		const group = sliderPatchKey(profileId, key);
		if (config[key] !== value) {
			const entry = { profileId, patch: { [key]: value } };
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
		if (!ready || diagnosticsBusy) return;
		diagnosticsBusy = true;
		try {
			const ok = await writeClipboardText(formatDiagnosticsReport(await diagnosticsReport()));
			setDiagnosticsFeedback(ok ? 'copied' : 'failed');
		} finally {
			diagnosticsBusy = false;
		}
	}

	async function resolveActiveTabId(lastFocusedOnly = false): Promise<number | null> {
		try {
			if (!lastFocusedOnly) {
				const current = await chrome.tabs?.query?.({ active: true, currentWindow: true });
				if (current?.[0]?.id != null) return current[0].id;
			}
			const lastFocused = await chrome.tabs?.query?.({ active: true, lastFocusedWindow: true });
			return lastFocused?.[0]?.id ?? null;
		} catch {
			return null;
		}
	}

	async function queryTabDiagnostics(tabId: number) {
		try {
			const raw = await Promise.race([
				chrome.tabs?.sendMessage?.(tabId, { __padmonk: GET_DIAGNOSTICS }, { frameId: 0 }),
				new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 800)),
			]);
			return parseTabDiagnosticsSnapshot(raw);
		} catch {
			return null;
		}
	}

	async function diagnosticsReport() {
		const candidates: number[] = [];
		const addCandidate = (id: number | null) => {
			if (id != null && !candidates.includes(id)) candidates.push(id);
		};
		addCandidate(activeTabId);
		addCandidate(await resolveActiveTabId(false));
		addCandidate(await resolveActiveTabId(true));
		for (const tabId of candidates) {
			const tabSnapshot = await queryTabDiagnostics(tabId);
			if (tabSnapshot) return tabSnapshot;
		}

		let extensionVersion = 'unknown';
		try {
			extensionVersion = chrome.runtime?.getManifest?.().version ?? 'unknown';
		} catch {
			extensionVersion = 'unknown';
		}
		// Read after the await so the fallback reflects live pstate, not a click-time snapshot.
		return {
			matchedTab: false,
			extensionVersion,
			activeProfileName,
			durableEnabled: config.enabled,
			showHud: config.showHud,
			lockPointerOnClick: config.lockPointerOnClick,
			locale: config.locale,
			toggleCombo: comboLabel(config.toggleCombo, 'en', layoutMap),
			helpCombo: comboLabel(config.helpCombo, 'en', layoutMap),
			unlockCombo: comboLabel(
				resolveUnlockCombo(
					config.unlockCombo,
					supportsRightControlUnlock() &&
						!config.bindings.ControlRight &&
						config.mouseLStickInput !== 'ControlRight',
				),
				'en',
				layoutMap,
			),
			profileCount: pstate.profiles.length,
			note: 'Active tab is not a matched Xbox/tester surface or content bridge did not reply.',
		} satisfies FallbackDiagnosticsSnapshot;
	}

	async function requestResetSliders(): Promise<void> {
		if (!ready) return;
		resetConfirmOpen = true;
		await tick();
		resetCancel?.focus(); // land on the safe action
	}

	/**
	 * Close the inline confirm. Focus returns to the Reset trigger only when it was
	 * inside the confirm UI (or forced), so closes caused by edits elsewhere never
	 * steal focus from the control being used.
	 */
	async function closeResetConfirm(restoreFocus?: boolean): Promise<void> {
		if (!resetConfirmOpen) return;
		const active = document.activeElement;
		const hadFocus = active === document.body || (!!active && !!resetConfirm?.contains(active));
		resetConfirmOpen = false;
		if (!(restoreFocus ?? hadFocus)) return;
		await tick();
		resetTrigger?.focus();
	}

	function confirmResetSliders(): void {
		if (!ready) return;
		void closeResetConfirm(true);
		const profileId = targetProfileId();
		cancelPendingSliderPatchesForProfile(pendingSliderPatches, sliderDispatcher, profileId);
		queueProfilePatch({
			sensitivity: DEFAULT_CONFIG.sensitivity,
			verticalScale: DEFAULT_CONFIG.verticalScale,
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
						bind:this={resetTrigger}
						type="button"
						class="text-pad-muted hover:text-pad-accent cursor-pointer text-2xs uppercase tracking-widest"
						disabled={!ready}
						onclick={() => void requestResetSliders()}
					>
						{m.popup_reset({}, { locale: config.locale })}
					</button>
				{/if}
			</div>
			{#if resetConfirmOpen}
				<div
					bind:this={resetConfirm}
					role="alertdialog"
					aria-label={m.popup_reset({}, { locale: config.locale })}
					class="border-pad-border bg-pad-bg/60 flex items-center justify-between gap-2 rounded-sm border px-2 py-1.5"
				>
					<span class="text-pad-text text-2xs leading-snug">
						{m.popup_reset_confirm({}, { locale: config.locale })}
					</span>
					<div class="flex shrink-0 items-center gap-1.5">
						<button
							bind:this={resetCancel}
							type="button"
							class="border-pad-border text-pad-muted hover:text-pad-text cursor-pointer rounded-sm border px-1.5 py-0.5 text-2xs font-semibold"
							onclick={() => void closeResetConfirm(true)}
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
							onchange={(e) => setNumber(s, e.currentTarget)}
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
				disabled={!ready}
				aria-busy={diagnosticsBusy}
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
