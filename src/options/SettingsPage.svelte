<script lang="ts">
	// Settings page: explicit Save Global / Save Profile drafts over the shared
	// OptionsStore authority. Every adopted authority is three-way rebased into
	// the drafts, so external edits land while local unsaved edits survive.
	import { onMount } from 'svelte';
	import { aimConfigValue, type AimSettingKey } from '../core/aim-settings';
	import { isValidMouseLStickInput } from '../core/config';
	import { actionKey, allBindsConfigured } from '../core/controller-actions';
	import { profilesToBundle } from '../core/profile';
	import {
		createProfile,
		inProfileConflict,
		normalizeProfilesState,
		resolveProfileId,
		type Globals,
		type Profile,
		type ProfilesMutationCommand,
		type ProfilesState,
	} from '../core/profiles';
	import { prettyInput } from '../core/labels';
	import { m, type Locale } from '../core/i18n';
	import { subscribeKeyboardLayout, supportsKeyboardLock } from '../shared/keyboard-layout';
	import {
		bindingDelta,
		globalsPatch,
		hasPatch,
		hasProfileDraftChanges,
		profilePatch,
		rebaseGlobalsDraft,
		rebaseProfileDraft,
	} from './settings-drafts';
	import {
		configFromDraft,
		exportProfileDraft,
		importedDraftValues,
	} from './settings-profile-projection';
	import type { OptionsStore } from './options-store.svelte';
	import { attachCaptureListeners, type CaptureListeners } from './settings-capture';
	import {
		editGlobalCollision,
		firstGlobalCollision,
		type ComboKinds,
	} from './settings-validation';
	import AimSettingsPanel from './AimSettingsPanel.svelte';
	import BindingsEditor from './BindingsEditor.svelte';
	import ConfirmDialog from './ConfirmDialog.svelte';
	import ConflictDialog from './ConflictDialog.svelte';
	import GlobalSettingsCard from './GlobalSettingsCard.svelte';
	import GlobalShortcutModal from './GlobalShortcutModal.svelte';
	import ImportExportPanel from './ImportExportPanel.svelte';
	import ProfileTabs from './ProfileTabs.svelte';
	import type { Action, Combo, Config } from '../core/types';

	let { store, active = true }: { store: OptionsStore; active?: boolean } = $props();

	type Capturing =
		| { kind: 'binding'; action: Action; id: string }
		| { kind: 'activation' }
		| { kind: 'toggle' | 'help' | 'unlock' }
		| null;
	type Submitted = { globals?: Globals; profile?: Profile };

	const seed = normalizeProfilesState(undefined);
	let activeProfileId = $state('');
	let committedGlobals = $state.raw<Globals>(seed.globals);
	let draftGlobals = $state.raw<Globals>(seed.globals);
	let committedProfile = $state.raw<Profile>(seed.profiles[0]);
	let draftProfile = $state.raw<Profile>(seed.profiles[0]);
	let saving = $state(false);
	let saved = $state(false);
	let globalError = $state<string | null>(null);
	let layoutMap = $state.raw<ReadonlyMap<string, string> | undefined>(undefined);
	let capturing = $state.raw<Capturing>(null);
	let blocked = $state.raw<{ inputLabel: string; comboKinds: ComboKinds } | null>(null);
	let conflict = $state.raw<{
		inputLabel: string;
		currentActionKey: string;
		newActionKey: string;
		apply: () => void;
	} | null>(null);
	let deleteTarget = $state.raw<{ id: string; name: string } | null>(null);
	let deleteError = $state<string | null>(null);
	let profilesHeading = $state<HTMLHeadingElement | null>(null);
	let captureListeners: CaptureListeners | undefined;
	/** Bumps on every draft edit or profile load; stale file reads are dropped. */
	let epoch = 0;
	let savedTimer: ReturnType<typeof setTimeout> | undefined;

	const locale = $derived(store.locale);
	const profiles = $derived(store.state?.profiles ?? []);
	const tabs = $derived(profiles.map((p) => ({ id: p.id, name: p.name })));
	const globalsDirty = $derived(hasPatch(globalsPatch(committedGlobals, draftGlobals)));
	const profileDirty = $derived(hasProfileDraftChanges(committedProfile, draftProfile));
	const bindsComplete = $derived(allBindsConfigured(draftProfile.bindings));
	const hasAnyBindings = $derived(Object.keys(draftProfile.bindings).length > 0);
	const draftConfig = $derived(configFromDraft(draftGlobals, draftProfile));
	// Saving blocks authority-changing actions, not local draft edits.
	const editLocked = $derived(!store.ready || (store.pending && !saving));
	const actionLocked = $derived(!store.ready || store.pending);
	// Bundle import is the recovery path when authority could not be read, so it
	// only waits for an in-flight action, never for `ready`.
	const importLocked = $derived(store.pending);

	const label = (inputId: string): string => prettyInput(inputId, locale, layoutMap);

	function loadProfile(state: ProfilesState, id: string): void {
		const profile = state.profiles.find((p) => p.id === id) ?? state.profiles[0];
		// Capture, conflict, and shortcut-block state belong to the old profile.
		capturing = null;
		conflict = null;
		blocked = null;
		captureListeners?.reset();
		activeProfileId = profile.id;
		committedProfile = structuredClone(profile);
		draftProfile = structuredClone(profile);
		epoch++;
	}

	/** Rebase drafts onto adopted authority; `submitted` replaces the base after an own save. */
	function reconcile(state: ProfilesState, submitted: Submitted = {}): void {
		if (saving) return; // settled once by save() with the submitted snapshot
		const globals = rebaseGlobalsDraft(
			submitted.globals ?? committedGlobals,
			draftGlobals,
			state.globals,
		);
		committedGlobals = globals.base;
		draftGlobals = globals.draft;
		const fresh = state.profiles.find((p) => p.id === activeProfileId);
		if (!fresh) return loadProfile(state, resolveProfileId(state, null, null));
		const profile = rebaseProfileDraft(submitted.profile ?? committedProfile, draftProfile, fresh);
		committedProfile = profile.base;
		draftProfile = profile.draft;
	}

	function editProfile(patch: Partial<Profile>): void {
		if (editLocked) return;
		draftProfile = { ...draftProfile, ...patch };
		epoch++;
	}

	function editGlobals(patch: Partial<Globals>): void {
		if (editLocked) return;
		globalError = null;
		const next: Globals = { ...draftGlobals, ...patch };
		if ('unlockCombo' in patch && patch.unlockCombo === undefined) {
			delete next.unlockCombo;
		}
		draftGlobals = next;
		epoch++;
	}

	function resetTransient(): void {
		capturing = null;
		conflict = null;
		blocked = null;
		if (!store.pending) deleteTarget = null;
	}

	function flashSaved(): void {
		saved = true;
		clearTimeout(savedTimer);
		savedTimer = setTimeout(() => (saved = false), 1200);
	}

	/** Run `proceed` after an optional discard confirmation when profile-dirty. */
	function guardDiscard(proceed: () => void): void {
		if (profileDirty && !window.confirm(m.opt_dirty_prompt({}, { locale }))) return;
		proceed();
	}

	const canLockEscape = supportsKeyboardLock();
	let escapeNotice = $state<'global' | 'profile' | null>(null);

	// ---- capture ---------------------------------------------------------------

	function toggleCapture(next: Exclude<Capturing, null>): void {
		if (editLocked) return;
		escapeNotice = null;
		const same =
			capturing?.kind === next.kind &&
			(next.kind !== 'binding' || (capturing as { id: string }).id === next.id);
		capturing = same ? null : next;
	}

	function blockIfGlobal(inputId: string): boolean {
		const comboKinds = editGlobalCollision([committedGlobals, draftGlobals], draftProfile, inputId);
		if (comboKinds) blocked = { inputLabel: label(inputId), comboKinds };
		return comboKinds !== null;
	}

	function askConflict(
		inputId: string,
		currentActionKey: string,
		newActionKey: string,
		apply: () => void,
	): void {
		conflict = { inputLabel: label(inputId), currentActionKey, newActionKey, apply };
	}

	function commitBinding(inputId: string): void {
		if (editLocked || capturing?.kind !== 'binding') return;
		const { action } = capturing;
		capturing = null;
		if (blockIfGlobal(inputId)) return;
		const key = actionKey(action);
		const bind = (extra: Partial<Profile> = {}): void =>
			editProfile({ bindings: { ...draftProfile.bindings, [inputId]: { ...action } }, ...extra });
		// Reclaiming the activation input needs confirmation, then clears it.
		if (draftProfile.mouseLStickInput === inputId)
			return askConflict(inputId, 'mouseLStick', key, () => bind({ mouseLStickInput: null }));
		const reuse = inProfileConflict(draftProfile.bindings, inputId, key);
		if (reuse) return askConflict(inputId, reuse.currentActionKey, key, () => bind());
		bind();
	}

	function commitActivation(inputId: string): void {
		if (editLocked || capturing?.kind !== 'activation') return;
		capturing = null;
		if (!isValidMouseLStickInput(inputId) || blockIfGlobal(inputId)) return;
		const existing = draftProfile.bindings[inputId];
		if (!existing) return editProfile({ mouseLStickInput: inputId });
		askConflict(inputId, actionKey(existing), 'mouseLStick', () => {
			const { [inputId]: _removed, ...bindings } = draftProfile.bindings;
			editProfile({ bindings, mouseLStickInput: inputId });
		});
	}

	function commitCombo(combo: Combo): void {
		if (
			editLocked ||
			(capturing?.kind !== 'toggle' && capturing?.kind !== 'help' && capturing?.kind !== 'unlock')
		) {
			return;
		}
		const key =
			capturing.kind === 'toggle'
				? 'toggleCombo'
				: capturing.kind === 'help'
					? 'helpCombo'
					: 'unlockCombo';
		capturing = null;
		editGlobals({ [key]: combo });
	}

	function confirmConflict(): void {
		if (editLocked) return;
		const apply = conflict?.apply;
		conflict = null;
		apply?.();
	}

	function unbind(inputId: string): void {
		const { [inputId]: _removed, ...bindings } = draftProfile.bindings;
		editProfile({ bindings });
	}

	// ---- authority actions -----------------------------------------------------

	function shortcutLabel(kinds: ComboKinds): string {
		const toggle = m.opt_shortcut_toggle({}, { locale });
		const help = m.opt_shortcut_help({}, { locale });
		const unlock = m.opt_shortcut_unlock({}, { locale });
		return kinds
			.map((kind) => (kind === 'toggle' ? toggle : kind === 'help' ? help : unlock))
			.join(' / ');
	}

	/** Send one save; drafts settle against the submitted snapshot so later edits survive. */
	async function save(command: ProfilesMutationCommand, submitted: Submitted): Promise<void> {
		saving = true;
		const result = await store.mutate(command);
		saving = false;
		if (store.state) reconcile(store.state, result.ok ? submitted : {});
		if (result.ok) flashSaved();
	}

	/** Save Global: block on any profile's global-shortcut collision, naming the profile. */
	async function saveGlobal(): Promise<void> {
		if (actionLocked || !store.state) return;
		const submitted = draftGlobals;
		for (const profile of [...store.state.profiles, draftProfile]) {
			const hit = firstGlobalCollision(submitted, profile);
			if (!hit) continue;
			const body = m.opt_global_block_body(
				{ input: label(hit.inputId), shortcut: shortcutLabel(hit.comboKinds) },
				{ locale },
			);
			globalError = `${profile.name}: ${body}`;
			return;
		}
		globalError = null;
		const patch = globalsPatch(committedGlobals, submitted);
		if (hasPatch(patch)) await save({ type: 'update-globals', patch }, { globals: submitted });
	}

	/** Save Profile validates durable globals only, never unrelated unsaved global drafts. */
	async function saveProfile(): Promise<void> {
		if (actionLocked || !hasAnyBindings) return;
		const submitted = draftProfile;
		const hit = firstGlobalCollision(committedGlobals, submitted);
		if (hit) {
			blocked = { inputLabel: label(hit.inputId), comboKinds: hit.comboKinds };
			return;
		}
		if (!hasProfileDraftChanges(committedProfile, submitted)) return;
		await save(
			{
				type: 'save-profile',
				id: activeProfileId,
				patch: profilePatch(committedProfile, submitted),
				delta: bindingDelta(committedProfile.bindings, submitted.bindings),
			},
			{ profile: submitted },
		);
	}

	async function structural(
		command: ProfilesMutationCommand,
		select?: (state: ProfilesState) => string | undefined,
	): Promise<boolean> {
		if (actionLocked) return false;
		const result = await store.mutate(command);
		const id = result.ok ? select?.(result.state) : undefined;
		if (result.ok && id) loadProfile(result.state, id);
		return result.ok;
	}

	function onSelect(id: string): void {
		const state = store.state;
		if (!actionLocked && state) guardDiscard(() => loadProfile(state, id));
	}

	function onAdd(): void {
		if (actionLocked) return;
		guardDiscard(() => {
			const fresh = createProfile(m.opt_new_profile({}, { locale }));
			void structural({ type: 'add-profile', profile: fresh }, () => fresh.id);
		});
	}

	function onDuplicate(id: string): void {
		if (actionLocked) return;
		guardDiscard(() => {
			const before = new Set(profiles.map((p) => p.id));
			void structural(
				{ type: 'duplicate-profile', id },
				(s) => s.profiles.find((p) => !before.has(p.id))?.id,
			);
		});
	}

	function onDelete(id: string): void {
		const profile = profiles.find((p) => p.id === id);
		if (actionLocked || profiles.length < 2 || !profile) return;
		guardDiscard(() => {
			deleteError = null;
			deleteTarget = { id, name: profile.name };
		});
	}

	async function confirmDelete(): Promise<void> {
		const target = deleteTarget;
		if (!target || actionLocked) return;
		const result = await store.mutate(
			{ type: 'delete-profile', id: target.id },
			{ reportError: false },
		);
		if (result.ok) deleteTarget = null;
		else deleteError = result.error;
	}

	// ---- import / export -------------------------------------------------------

	function applyConfig(cfg: Config): void {
		if (actionLocked) return;
		const next = importedDraftValues(cfg);
		editProfile(next.profile);
		editGlobals({ showHud: undefined, ...next.globals });
	}

	/** Bundle import replaces all authority; dirty drafts need explicit discard. */
	async function importBundle(imported: ProfilesState): Promise<void> {
		if (importLocked) return;
		if ((globalsDirty || profileDirty) && !window.confirm(m.opt_dirty_prompt({}, { locale })))
			return;
		resetTransient();
		globalError = null;
		const result = await store.importState(imported, { reportError: false });
		if (!result.ok) {
			store.error = m.opt_bundle_write_failed({}, { locale });
			return;
		}
		// A newer broadcast may already have been adopted; otherwise (recovering
		// from an unreadable authority) the committed import is the state.
		const state = store.state ?? result.state;
		committedGlobals = structuredClone(state.globals);
		draftGlobals = structuredClone(state.globals);
		loadProfile(state, resolveProfileId(state, null, null));
		flashSaved();
	}

	$effect(() => {
		if (!active) resetTransient();
	});

	$effect(() => {
		// Any capture change (commit, cancel, mode switch, page reset) drops a held modifier.
		void capturing;
		captureListeners?.reset();
	});

	$effect(() => {
		// Close a stale delete dialog once its target is gone or is the last profile.
		const target = deleteTarget;
		if (!target || store.pending) return;
		if (profiles.length < 2 || !profiles.some((p) => p.id === target.id)) {
			deleteTarget = null;
			deleteError = null;
		}
	});

	onMount(() => {
		if (store.state) reconcile(store.state);
		const unAdopt = store.onAdopt((state) => reconcile(state));
		const unLayout = subscribeKeyboardLayout((map) => (layoutMap = map));
		const unCapture = (captureListeners = attachCaptureListeners(window, {
			enabled: () => active && !editLocked,
			mode: () =>
				capturing?.kind === 'toggle' || capturing?.kind === 'help' || capturing?.kind === 'unlock'
					? 'combo'
					: (capturing?.kind ?? null),
			commitInput: (inputId) => {
				escapeNotice = null;
				return capturing?.kind === 'activation'
					? commitActivation(inputId)
					: commitBinding(inputId);
			},
			commitCombo: (combo) => {
				escapeNotice = null;
				commitCombo(combo);
			},
			cancel: () => {
				if (!canLockEscape && capturing) {
					escapeNotice =
						capturing.kind === 'toggle' || capturing.kind === 'help' || capturing.kind === 'unlock'
							? 'global'
							: 'profile';
				}
				capturing = null;
			},
		}));
		const onBeforeUnload = (e: BeforeUnloadEvent): void => {
			if (!globalsDirty && !profileDirty) return;
			e.preventDefault();
			e.returnValue = '';
		};

		window.addEventListener('beforeunload', onBeforeUnload);
		return () => {
			unAdopt();
			unLayout();
			clearTimeout(savedTimer);
			unCapture();
			captureListeners = undefined;
			window.removeEventListener('beforeunload', onBeforeUnload);
		};
	});
</script>

<ConflictDialog
	open={conflict !== null}
	{locale}
	inputLabel={conflict?.inputLabel ?? ''}
	currentActionKey={conflict?.currentActionKey ?? ''}
	newActionKey={conflict?.newActionKey ?? ''}
	onConfirm={confirmConflict}
	onCancel={() => !editLocked && (conflict = null)}
/>
<GlobalShortcutModal
	open={blocked !== null}
	{locale}
	inputLabel={blocked?.inputLabel ?? ''}
	comboKinds={blocked?.comboKinds ?? ['toggle']}
	onClose={() => !editLocked && (blocked = null)}
/>
<ConfirmDialog
	open={deleteTarget !== null}
	title={m.opt_profile_delete_title({ name: deleteTarget?.name ?? '' }, { locale })}
	body={m.opt_profile_delete_body({ name: deleteTarget?.name ?? '' }, { locale })}
	confirmLabel={m.opt_profile_delete_confirm({}, { locale })}
	cancelLabel={m.opt_profile_delete_cancel({}, { locale })}
	pending={store.pending}
	error={deleteError}
	fallbackFocus={profilesHeading}
	onConfirm={confirmDelete}
	onCancel={() => (deleteTarget = null)}
/>

<div class="flex items-center gap-2">
	<h1 class="text-pad-accent m-0 flex items-center gap-2 text-xl">
		🎮 {m.opt_title({}, { locale })}
	</h1>
	<span
		class="text-pad-accent text-xs transition-opacity duration-200"
		class:opacity-0={!saved}
		class:opacity-100={saved}>{m.opt_saved({}, { locale })}</span
	>
</div>
<p class="text-pad-muted mt-1 mb-4">
	{m.opt_intro_before_add({}, { locale })}
	<b class="text-pad-accent">{m.opt_add({}, { locale })}</b>
	{m.opt_intro_between({}, { locale })}
	<b class="text-pad-danger">×</b>
	{m.opt_intro_after_unbind({}, { locale })}
</p>

{#if store.error}
	<div
		role="alert"
		class="border-pad-danger-border text-pad-danger mb-4 rounded-md border bg-transparent px-3 py-2 text-sm"
	>
		⚠ {store.error}
	</div>
{/if}

{#if escapeNotice === 'global'}
	<div
		role="alert"
		class="border-pad-danger-border text-pad-danger mb-3 flex items-center justify-between gap-2 rounded-md border bg-transparent px-3 py-2 text-xs"
	>
		<span>⚠ {m.opt_escape_unsupported({}, { locale })}</span>
		<button
			type="button"
			class="text-pad-danger/80 hover:text-pad-danger cursor-pointer px-1 text-sm leading-none"
			aria-label={m.overlay_close({}, { locale })}
			onclick={() => (escapeNotice = null)}
		>
			×
		</button>
	</div>
{/if}

<GlobalSettingsCard
	globals={draftGlobals}
	{locale}
	{layoutMap}
	dirty={globalsDirty}
	error={globalError}
	disabled={editLocked}
	saveDisabled={actionLocked}
	capturing={capturing?.kind === 'toggle' ||
	capturing?.kind === 'help' ||
	capturing?.kind === 'unlock'
		? capturing.kind
		: null}
	onEnabledChange={(enabled) => editGlobals({ enabled })}
	onShowHudChange={(value) => editGlobals({ showHud: value ? undefined : false })}
	onLocaleChange={(value: Locale) => editGlobals({ locale: value })}
	onToggleCapture={(kind) => toggleCapture({ kind })}
	onResetUnlock={() => editGlobals({ unlockCombo: undefined })}
	onSave={saveGlobal}
/>

<section class="pad-panel-bg border-pad-border rounded-md border p-4">
	<div class="mb-3 flex items-center justify-between gap-3">
		<h2
			bind:this={profilesHeading}
			tabindex="-1"
			class="text-pad-muted text-sm font-normal tracking-widest uppercase focus:outline-none"
		>
			{m.opt_profiles_section({}, { locale })}
		</h2>
		<div class="flex items-center gap-2">
			{#if profileDirty}
				<span class="text-pad-capture text-2xs tracking-wide uppercase"
					>{m.opt_unsaved({}, { locale })}</span
				>
			{/if}
			<button
				type="button"
				class="bg-pad-green text-pad-white cursor-pointer rounded-md px-3.5 py-1.5 text-sm font-semibold hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
				disabled={actionLocked || !profileDirty || !hasAnyBindings}
				title={!bindsComplete ? m.opt_unmapped_warning({}, { locale }) : undefined}
				onclick={saveProfile}
			>
				{m.opt_save_profile({}, { locale })}
			</button>
		</div>
	</div>
	<ProfileTabs
		profiles={tabs}
		{activeProfileId}
		{locale}
		{onSelect}
		onRename={(id, name) => void structural({ type: 'rename-profile', id, name })}
		{onAdd}
		{onDuplicate}
		{onDelete}
		canDelete={profiles.length > 1}
		disabled={actionLocked}
	/>
	{#if !bindsComplete}
		<div
			role="alert"
			class="bg-pad-danger text-pad-bg mt-4 rounded-md px-3 py-2 text-sm font-semibold"
		>
			⚠ {m.opt_unmapped_warning({}, { locale })}
		</div>
	{/if}
	{#if escapeNotice === 'profile'}
		<div
			role="alert"
			class="border-pad-danger-border text-pad-danger mt-3 flex items-center justify-between gap-2 rounded-md border bg-transparent px-3 py-2 text-xs"
		>
			<span>⚠ {m.opt_escape_unsupported({}, { locale })}</span>
			<button
				type="button"
				class="text-pad-danger/80 hover:text-pad-danger cursor-pointer px-1 text-sm leading-none"
				aria-label={m.overlay_close({}, { locale })}
				onclick={() => (escapeNotice = null)}
			>
				×
			</button>
		</div>
	{/if}
	<BindingsEditor
		bindings={draftProfile.bindings}
		{locale}
		{layoutMap}
		disabled={editLocked}
		capturingId={capturing?.kind === 'binding' ? capturing.id : null}
		onToggleCapture={(action, id) => toggleCapture({ kind: 'binding', action, id })}
		onUnbind={unbind}
	/>
	<AimSettingsPanel
		config={draftConfig}
		profile={draftProfile}
		{locale}
		{layoutMap}
		disabled={editLocked}
		capturingActivation={capturing?.kind === 'activation'}
		onNumberChange={(key: AimSettingKey, raw) => editProfile({ [key]: aimConfigValue(key, raw) })}
		onBooleanChange={(key, value) => editProfile({ [key]: value })}
		onToggleActivationCapture={() => toggleCapture({ kind: 'activation' })}
		onUnbindActivation={() => editProfile({ mouseLStickInput: null })}
		onModeChange={(mouseLStickMode) => editProfile({ mouseLStickMode })}
	/>
	<ImportExportPanel
		{locale}
		ready={store.ready}
		locked={actionLocked}
		{importLocked}
		profileExport={() => exportProfileDraft(draftGlobals, draftProfile)}
		bundleExport={() => (store.state ? profilesToBundle(store.state) : null)}
		draftStamp={() => epoch}
		onProfileConfig={applyConfig}
		onBundle={(state) => void importBundle(state)}
		onBundleError={(message) => (store.error = message)}
	/>
</section>
