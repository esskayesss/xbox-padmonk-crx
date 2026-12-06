<script lang="ts">
	import { onMount } from 'svelte';
	import { aimConfigValue, type AimSettingKey } from '../core/aim-settings';
	import { isValidMouseLStickInput } from '../core/config';
	import { actionKey, allBindsConfigured } from '../core/controller-actions';
	import { bundleFromImport, profileToConfig, profilesToBundle } from '../core/profile';
	import {
		createProfile,
		globalCollisions,
		inProfileConflict,
		normalizeProfilesState,
		profileInputSet,
		resolveProfileId,
		validateBindPlan,
		type GlobalCollisionKind,
		type Globals,
		type Profile,
		type ProfilesMutationCommand,
		type ProfilesState,
	} from '../core/profiles';
	import { comboFromEvent, isModifierCode } from '../core/combos';
	import { prettyInput } from '../core/labels';
	import { m } from '../core/i18n';
	import { subscribeKeyboardLayout } from '../shared/keyboard-layout';
	import {
		importProfiles,
		mutateProfiles,
		mutateProfilesAndReread,
		readProfilesAuthority,
	} from '../shared/profiles-mutation-client';
	import { onProfilesChanged } from '../shared/profiles-storage';
	import {
		bindingDelta,
		globalsPatch,
		hasBindingDelta,
		hasPatch,
		hasProfileDraftChanges,
		profilePatch,
		rebaseGlobalsDraft,
		rebaseProfileDraft,
	} from './settings-drafts';
	import { BundleImportController } from './bundle-import-controller';
	import {
		isCurrentSingleProfileImport,
		SingleProfileImportController,
		type SingleProfileImportStamp,
	} from './single-profile-import-controller';
	import {
		configFromDraft,
		exportProfileDraft,
		importedDraftValues,
	} from './settings-profile-projection';
	import { StructuralMutationCoordinator } from './settings-interaction-coordinator';
	import { rereadStructuralAuthority } from './structural-authority-reread';
	import { SaveTransactionCoordinator, settleDraftSave } from './settings-save-coordinator';
	import ConflictDialog from './ConflictDialog.svelte';
	import GlobalSettingsCard from './GlobalSettingsCard.svelte';
	import GlobalShortcutModal from './GlobalShortcutModal.svelte';
	import AimSettingsPanel from './AimSettingsPanel.svelte';
	import BindingsEditor from './BindingsEditor.svelte';
	import ImportExportPanel from './ImportExportPanel.svelte';
	import ProfileTabs from './ProfileTabs.svelte';
	import type { Action, Combo, Config } from '../core/types';
	import type { Locale } from '../core/i18n';

	let {
		active = true,
		importBlocked = false,
		onImportPendingChange = () => {},
		onSavePendingChange = () => {},
		onStructuralPendingChange = () => {},
	}: {
		active?: boolean;
		importBlocked?: boolean;
		onImportPendingChange?: (pending: boolean) => void;
		onSavePendingChange?: (pending: boolean) => void;
		onStructuralPendingChange?: (pending: boolean) => void;
	} = $props();

	const seed = normalizeProfilesState(undefined);
	let pstate = $state<ProfilesState>(seed);
	let activeProfileId = $state('');
	let committedGlobals = $state<Globals>(structuredClone(seed.globals));
	let committedProfile = $state<Profile>(structuredClone(seed.profiles[0]));
	let draftGlobals = $state<Globals>(structuredClone(seed.globals));
	let draftProfile = $state<Profile>(structuredClone(seed.profiles[0]));
	let globalsDirty = $state(false);
	let profileDirty = $state(false);
	let globalsGeneration = 0;
	let profileGeneration = 0;
	let ready = $state(false);
	let layoutMap = $state<ReadonlyMap<string, string> | undefined>(undefined);

	const locale = $derived(draftGlobals.locale);
	const bindsComplete = $derived(allBindsConfigured(draftProfile.bindings));
	const hasAnyBindings = $derived(Object.keys(draftProfile.bindings).length > 0);
	const draftConfig = $derived(draftToConfig());
	const canDelete = $derived(pstate.profiles.length > 1);
	const tabs = $derived(pstate.profiles.map((p) => ({ id: p.id, name: p.name })));

	type Capturing =
		| { kind: 'binding'; action: Action; id: string }
		| { kind: 'activation' }
		| { kind: 'toggle' | 'help' }
		| null;
	let capturing = $state<Capturing>(null);
	let pendingModifierCode: string | null = null;

	let globalModal = $state<{
		open: boolean;
		inputLabel: string;
		comboKind: 'toggle' | 'help' | 'both';
	}>({
		open: false,
		inputLabel: '',
		comboKind: 'toggle',
	});
	let conflict = $state<{
		open: boolean;
		inputLabel: string;
		currentActionKey: string;
		newActionKey: string;
	}>({ open: false, inputLabel: '', currentActionKey: '', newActionKey: '' });
	let pendingBind: { inputId: string; action: Action; clearActivation?: boolean } | null = null;
	let pendingActivation: { inputId: string; clearBinding?: boolean } | null = null;

	let saved = $state(false);
	let globalError = $state<string | null>(null);
	let mutationError = $state<string | null>(null);

	let importPending = $state(false);
	let structuralPending = $state(false);
	let savePending = $state(false);
	const structuralCoordinator = new StructuralMutationCoordinator<ProfilesState>();
	const saveCoordinator = new SaveTransactionCoordinator<ProfilesState>();
	// Saving blocks authority-changing actions, not local draft edits.
	const editLocked = $derived(!ready || importPending || structuralPending);
	const actionLocked = $derived(editLocked || savePending);
	const importLocked = $derived(actionLocked || importBlocked);
	let singleProfileImportGeneration = 0;
	let savedTimer: ReturnType<typeof setTimeout> | null = null;

	function setImportPending(value: boolean): void {
		importPending = value;
		onImportPendingChange(value);
	}

	function setSavePending(value: boolean): void {
		savePending = value;
		onSavePendingChange(value);
	}

	function setStructuralPending(value: boolean): void {
		structuralPending = value;
		onStructuralPendingChange(value);
	}

	const profileImporter = new SingleProfileImportController<SingleProfileImportStamp>({
		begin: () => {
			if (importLocked) return null;
			singleProfileImportGeneration++;
			return singleProfileImportStamp();
		},
		isCurrent: (stamp) =>
			!importLocked && isCurrentSingleProfileImport(stamp, singleProfileImportStamp()),
		apply: (text) => applyConfigToDraft(profileToConfig(JSON.parse(text))),
		onInvalidJson: (error) =>
			alert(
				m.opt_invalid_json(
					{ error: error instanceof Error ? error.message : String(error) },
					{ locale },
				),
			),
		onInvalidFile: (error) =>
			alert(
				m.opt_invalid_file(
					{ error: error instanceof Error ? error.message : String(error) },
					{ locale },
				),
			),
	});

	const bundleImporter = new BundleImportController<ProfilesState>({
		hasDirtyDraft: () => globalsDirty || hasProfileDraftChanges(committedProfile, draftProfile),
		confirmDiscard: () => window.confirm(m.opt_dirty_prompt({}, { locale })),
		beforeStart: () => {
			singleProfileImportGeneration++;
			capturing = null;
			pendingBind = null;
			pendingActivation = null;
			conflict = { ...conflict, open: false };
			globalModal = { ...globalModal, open: false };
		},
		setPending: setImportPending,
		reread: readProfilesAuthority,
		applyCurrent: (state) => applyStorageAuthority(state),
		adoptImported: (state) => adoptImportedAuthority(state),
		parse: (text) => bundleFromImport(JSON.parse(text)),
		write: async (state) => (await importProfiles(state)).ok,
		onInvalid: (error) => (mutationError = bundleError(error)),
		onWriteRejected: () => (mutationError = m.opt_bundle_write_failed({}, { locale })),
		onRefreshFailed: () => (mutationError = m.opt_bundle_saved_refresh_failed({}, { locale })),
		onSaved: () => {
			mutationError = null;
			flashSaved();
		},
	});

	function singleProfileImportStamp(): SingleProfileImportStamp {
		return {
			activeProfileId,
			profileGeneration,
			globalsGeneration,
			uploadGeneration: singleProfileImportGeneration,
			wholeStoreGeneration: bundleImporter.generation,
		};
	}

	function flashSaved(): void {
		saved = true;
		if (savedTimer) clearTimeout(savedTimer);
		savedTimer = setTimeout(() => (saved = false), 1200);
	}

	async function rereadAuthority(): Promise<ProfilesState | null> {
		try {
			return await readProfilesAuthority();
		} catch (error) {
			mutationError = error instanceof Error ? error.message : String(error);
			console.error('padmonk: settings profiles read failed:', error);
			return null;
		}
	}

	/** Wait for worker ACK, then reread worker-owned authority. */
	async function commitSaveCommand(
		command: ProfilesMutationCommand,
	): Promise<{ acknowledged: boolean; authority: ProfilesState | null }> {
		const { response, authority } = await mutateProfilesAndReread(command, rereadAuthority);
		if (!response.ok) {
			mutationError = response.error;
			console.error('padmonk: settings profiles save failed:', response.error);
			return { acknowledged: false, authority };
		}
		if (authority) mutationError = null;
		return { acknowledged: authority !== null, authority };
	}

	/** Finish one save before applying broadcast authority deferred during it. */
	function finishSaveTransaction(
		transaction: ReturnType<typeof saveCoordinator.begin>,
		failureAuthority: ProfilesState | null,
	): void {
		if (!transaction) return;
		const deferred = saveCoordinator.finish(transaction);
		setSavePending(false);
		if (failureAuthority) applyStorageAuthority(failureAuthority);
		if (deferred) applyStorageAuthority(deferred);
	}

	/** Lock profile identity until command, authority reread, and deferred-event reread settle. */
	async function commitStructuralMutation(
		command: ProfilesMutationCommand,
		onCommitted: (authority: ProfilesState) => void,
	): Promise<void> {
		if (actionLocked || !structuralCoordinator.begin()) return;
		setStructuralPending(true);
		try {
			const response = await mutateProfiles(command);
			// Always reconcile worker authority, including rejected mutations. A storage
			// event deferred during this lock requires exactly one final worker reread.
			const authority = await rereadStructuralAuthority(
				structuralCoordinator as unknown as Parameters<typeof rereadStructuralAuthority>[0],
				rereadAuthority,
			);
			if (!authority) return; // rereadAuthority already reports failure; never claim state.
			if (!response.ok) {
				mutationError = response.error;
				applyStorageAuthority(authority);
				return;
			}
			mutationError = null;
			onCommitted(authority);
		} finally {
			// A last storage event can arrive after final snapshot. Apply its authority
			// rather than silently dropping it; shell remains locked until this point.
			const lateDeferred = structuralCoordinator.finish();
			if (lateDeferred) applyStorageAuthority(lateDeferred);
			setStructuralPending(false);
		}
	}

	function draftToConfig(): Config {
		return configFromDraft($state.snapshot(draftGlobals), $state.snapshot(draftProfile));
	}

	/** Load drafts for a profile id (clears profile-dirty). */
	function loadDraftProfile(id: string): void {
		const p = pstate.profiles.find((x) => x.id === id) ?? pstate.profiles[0];
		singleProfileImportGeneration++;
		profileGeneration++;
		activeProfileId = p.id;
		committedProfile = $state.snapshot(p);
		draftProfile = $state.snapshot(p);
		profileDirty = false;
	}

	function syncProfileDirty(): void {
		profileDirty = hasProfileDraftChanges(
			$state.snapshot(committedProfile),
			$state.snapshot(draftProfile),
		);
	}

	function syncGlobalsDirty(): void {
		globalsDirty = hasPatch(
			globalsPatch(
				$state.snapshot(committedGlobals) as Globals,
				$state.snapshot(draftGlobals) as Globals,
			),
		);
	}

	/** Run `proceed` after an optional discard confirmation when profile-dirty. */
	function guardDiscard(proceed: () => void): void {
		if (
			hasProfileDraftChanges(committedProfile, draftProfile) &&
			!window.confirm(m.opt_dirty_prompt({}, { locale }))
		)
			return;
		proceed();
	}

	function startCapture(c: Exclude<Capturing, null>): void {
		if (editLocked) return;
		pendingModifierCode = null;
		capturing = c;
	}
	function cancelCapture(): void {
		if (editLocked) return;
		pendingModifierCode = null;
		capturing = null;
	}

	/** Apply a raw input -> action into the draft (immutably) and mark dirty. */
	function setBind(inputId: string, action: Action): void {
		if (editLocked) return;
		const next = { ...$state.snapshot(draftProfile.bindings) };
		next[inputId] = { ...action } as Action;
		draftProfile.bindings = next;
		profileGeneration++;
		syncProfileDirty();
	}

	function findEditGlobalCollision(inputId: string): 'toggle' | 'help' | 'both' | null {
		// Edit-time warning is conservative: either durable globals or unsaved
		// global draft can become active before this profile draft is saved.
		// Check both `inputId` and any already-bound global combo codes whose
		// modifiers become reachable once `inputId` is added to the profile.
		const nextInputs = profileInputSet(
			$state.snapshot(draftProfile.bindings),
			draftProfile.mouseLStickInput,
		);
		nextInputs.add(inputId);

		const candidates = new Set<string>([inputId]);
		for (const g of [committedGlobals, draftGlobals]) {
			if (nextInputs.has(g.toggleCombo.code)) candidates.add(g.toggleCombo.code);
			if (nextInputs.has(g.helpCombo.code)) candidates.add(g.helpCombo.code);
		}

		const hits = new Set<GlobalCollisionKind>();
		for (const candidate of candidates) {
			for (const kind of globalCollisions(committedGlobals, candidate, nextInputs)) hits.add(kind);
			for (const kind of globalCollisions(draftGlobals, candidate, nextInputs)) hits.add(kind);
		}
		if (hits.size === 2) return 'both';
		return hits.has('toggle') ? 'toggle' : hits.has('help') ? 'help' : null;
	}

	function commitBinding(inputId: string): void {
		if (editLocked || capturing?.kind !== 'binding') return;
		const action = capturing.action;
		capturing = null;

		const comboKind = findEditGlobalCollision(inputId);
		if (comboKind) {
			globalModal = {
				open: true,
				inputLabel: prettyInput(inputId, locale, layoutMap),
				comboKind,
			};
			return;
		}

		// Controller bind reclaiming the activation input needs confirmation, then clears it.
		if (draftProfile.mouseLStickInput === inputId) {
			pendingBind = { inputId, action, clearActivation: true };
			conflict = {
				open: true,
				inputLabel: prettyInput(inputId, locale, layoutMap),
				currentActionKey: 'mouseLStick',
				newActionKey: actionKey(action),
			};
			return;
		}

		const reuse = inProfileConflict(
			$state.snapshot(draftProfile.bindings),
			inputId,
			actionKey(action),
		);
		if (reuse) {
			pendingBind = { inputId, action };
			conflict = {
				open: true,
				inputLabel: prettyInput(inputId, locale, layoutMap),
				currentActionKey: reuse.currentActionKey,
				newActionKey: actionKey(action),
			};
			return;
		}

		setBind(inputId, action);
	}

	function commitActivation(inputId: string): void {
		if (editLocked || capturing?.kind !== 'activation') return;
		capturing = null;
		if (!isValidMouseLStickInput(inputId)) return;

		const comboKind = findEditGlobalCollision(inputId);
		if (comboKind) {
			globalModal = {
				open: true,
				inputLabel: prettyInput(inputId, locale, layoutMap),
				comboKind,
			};
			return;
		}

		const existing = draftProfile.bindings[inputId];
		if (existing) {
			pendingActivation = { inputId, clearBinding: true };
			conflict = {
				open: true,
				inputLabel: prettyInput(inputId, locale, layoutMap),
				currentActionKey: actionKey(existing),
				newActionKey: 'mouseLStick',
			};
			return;
		}

		setActivation(inputId);
	}

	function setActivation(inputId: string | null): void {
		if (editLocked) return;
		draftProfile.mouseLStickInput = inputId;
		profileGeneration++;
		syncProfileDirty();
	}

	function setMouseLStickMode(mode: 'hold' | 'toggle'): void {
		if (editLocked) return;
		draftProfile.mouseLStickMode = mode;
		profileGeneration++;
		syncProfileDirty();
	}

	function confirmConflict(): void {
		if (editLocked) return;
		conflict = { ...conflict, open: false };
		if (pendingActivation) {
			if (pendingActivation.clearBinding) {
				const next = { ...$state.snapshot(draftProfile.bindings) };
				delete next[pendingActivation.inputId];
				draftProfile.bindings = next;
			}
			setActivation(pendingActivation.inputId);
			pendingActivation = null;
			return;
		}
		if (pendingBind) {
			setBind(pendingBind.inputId, pendingBind.action);
			if (pendingBind.clearActivation) setActivation(null);
			pendingBind = null;
		}
	}
	function cancelConflict(): void {
		if (editLocked) return;
		conflict = { ...conflict, open: false };
		pendingBind = null;
		pendingActivation = null;
	}
	function closeGlobalModal(): void {
		if (editLocked) return;
		globalModal = { ...globalModal, open: false };
	}

	function commitComboValue(combo: Combo): void {
		if (editLocked) return;
		if (capturing?.kind !== 'toggle' && capturing?.kind !== 'help') return;
		if (capturing.kind === 'toggle') draftGlobals.toggleCombo = combo;
		else draftGlobals.helpCombo = combo;
		pendingModifierCode = null;
		capturing = null;
		globalsGeneration++;
		syncGlobalsDirty();
	}

	/** Capture a global combo (toggle/help) into the DRAFT globals. */
	function commitCombo(e: KeyboardEvent): void {
		commitComboValue(comboFromEvent(e));
	}

	function unbind(id: string): void {
		if (editLocked) return;
		const next = { ...$state.snapshot(draftProfile.bindings) };
		delete next[id];
		draftProfile.bindings = next;
		profileGeneration++;
		syncProfileDirty();
	}

	function setNumber(key: AimSettingKey, raw: string): void {
		if (editLocked) return;
		draftProfile[key] = aimConfigValue(key, raw);
		profileGeneration++;
		syncProfileDirty();
	}
	function setBool(key: 'invertY' | 'lockPointerOnClick', value: boolean): void {
		if (editLocked) return;
		draftProfile[key] = value;
		profileGeneration++;
		syncProfileDirty();
	}

	function setEnabled(value: boolean): void {
		if (editLocked) return;
		draftGlobals.enabled = value;
		globalsGeneration++;
		syncGlobalsDirty();
	}
	function setShowHud(value: boolean): void {
		if (editLocked) return;
		draftGlobals.showHud = value ? undefined : false;
		globalsGeneration++;
		syncGlobalsDirty();
	}
	function setLocale(value: Locale): void {
		if (editLocked) return;
		draftGlobals.locale = value;
		globalsGeneration++;
		syncGlobalsDirty();
	}

	/** Save Global: block on a cross-profile global-shortcut collision. */
	async function saveGlobal(): Promise<void> {
		if (actionLocked) return;
		const submittedGlobals = $state.snapshot(draftGlobals) as Globals;
		const plans: Profile[] = [...pstate.profiles, $state.snapshot(draftProfile) as Profile];
		for (const p of plans) {
			const issues = validateBindPlan(submittedGlobals, p);
			const collisions = issues.filter((i) => i.kind === 'global-collision');
			if (collisions.length > 0) {
				const first = collisions[0]!;
				const inputId = first.inputId ?? '';
				const kinds = new Set(
					collisions.filter((i) => i.inputId === inputId).map((i) => i.comboKind),
				);
				const shortcut =
					kinds.has('toggle') && kinds.has('help')
						? `${m.opt_shortcut_toggle({}, { locale })} / ${m.opt_shortcut_help({}, { locale })}`
						: first.comboKind === 'help'
							? m.opt_shortcut_help({}, { locale })
							: m.opt_shortcut_toggle({}, { locale });
				globalError = m.opt_global_block_body(
					{
						input: prettyInput(inputId, locale, layoutMap),
						shortcut,
					},
					{ locale },
				);
				return;
			}
		}
		globalError = null;
		const patch = globalsPatch(committedGlobals, submittedGlobals);
		if (!hasPatch(patch)) {
			globalsDirty = false;
			return;
		}
		const submittedGeneration = globalsGeneration;
		const transaction = saveCoordinator.begin(submittedGlobals);
		if (!transaction) return;
		setSavePending(true);
		let failureAuthority: ProfilesState | null = null;
		try {
			const result = await commitSaveCommand({ type: 'update-globals', patch });
			if (!result.acknowledged || !result.authority) {
				failureAuthority = result.authority;
				return;
			}
			if (result.authority.revision < pstate.revision) return;
			pstate = result.authority;
			const settled = settleDraftSave(
				{
					base: $state.snapshot(committedGlobals),
					draft: $state.snapshot(draftGlobals),
					generation: globalsGeneration,
					dirty: globalsDirty,
				},
				transaction.submitted,
				submittedGeneration,
				{ ok: true, authority: result.authority.globals },
				rebaseGlobalsDraft,
			);
			committedGlobals = settled.base;
			draftGlobals = settled.draft;
			globalsDirty = settled.dirty;
			flashSaved();
		} finally {
			finishSaveTransaction(transaction, failureAuthority);
		}
	}

	/** Save Profile: patch + bindings stay inside one transaction and one reread. */
	async function saveProfile(): Promise<void> {
		if (actionLocked || !hasAnyBindings) return;
		const submittedProfile = $state.snapshot(draftProfile) as Profile;
		// Profile save persists only profile data. Validate durable globals, never
		// unrelated unsaved global draft, so discard cannot create a collision.
		const issues = validateBindPlan($state.snapshot(committedGlobals) as Globals, submittedProfile);
		const collisions = issues.filter((i) => i.kind === 'global-collision');
		if (collisions.length > 0) {
			const first = collisions[0]!;
			const inputId = first.inputId ?? '';
			const kinds = new Set(
				collisions.filter((i) => i.inputId === inputId).map((i) => i.comboKind),
			);
			const comboKind =
				kinds.has('toggle') && kinds.has('help') ? 'both' : (first.comboKind ?? 'toggle');
			globalModal = {
				open: true,
				inputLabel: prettyInput(inputId, locale, layoutMap),
				comboKind,
			};
			return;
		}
		const patch = profilePatch(committedProfile, submittedProfile);
		const delta = bindingDelta(committedProfile.bindings, submittedProfile.bindings);
		if (!hasProfileDraftChanges(committedProfile, submittedProfile)) {
			profileDirty = false;
			return;
		}
		const submittedGeneration = profileGeneration;
		const submittedId = activeProfileId;
		const command: ProfilesMutationCommand = {
			type: 'save-profile',
			id: submittedId,
			patch: hasPatch(patch) ? patch : {},
			delta: hasBindingDelta(delta) ? delta : {},
		};
		const transaction = saveCoordinator.begin(submittedProfile);
		if (!transaction) return;
		setSavePending(true);
		let failureAuthority: ProfilesState | null = null;
		try {
			const result = await commitSaveCommand(command);
			if (!result.acknowledged || !result.authority) {
				failureAuthority = result.authority;
				return;
			}
			const profile = result.authority.profiles.find((entry) => entry.id === submittedId);
			if (!profile || activeProfileId !== submittedId) {
				failureAuthority = result.authority;
				return;
			}
			if (result.authority.revision < pstate.revision) return;
			pstate = result.authority;
			const settled = settleDraftSave(
				{
					base: $state.snapshot(committedProfile),
					draft: $state.snapshot(draftProfile),
					generation: profileGeneration,
					dirty: profileDirty,
				},
				transaction.submitted,
				submittedGeneration,
				{ ok: true, authority: profile },
				rebaseProfileDraft,
			);
			committedProfile = settled.base;
			draftProfile = settled.draft;
			profileDirty = settled.dirty;
			flashSaved();
		} finally {
			finishSaveTransaction(transaction, failureAuthority);
		}
	}

	function onSelect(id: string): void {
		if (actionLocked) return;
		guardDiscard(() => loadDraftProfile(id));
	}
	function onRename(id: string, name: string): void {
		if (actionLocked) return;
		void commitStructuralMutation({ type: 'rename-profile', id, name }, (authority) => {
			applyStorageAuthority(authority);
		});
	}
	function onAdd(): void {
		if (actionLocked) return;
		guardDiscard(() => {
			const fresh = createProfile(m.opt_new_profile({}, { locale }));
			void commitStructuralMutation({ type: 'add-profile', profile: fresh }, (authority) => {
				applyStorageAuthority(authority);
				loadDraftProfile(fresh.id);
			});
		});
	}
	function onDuplicate(id: string): void {
		if (actionLocked) return;
		guardDiscard(() => {
			const before = new Set(pstate.profiles.map((p) => p.id));
			void commitStructuralMutation({ type: 'duplicate-profile', id }, (authority) => {
				applyStorageAuthority(authority);
				const created = authority.profiles.find((p) => !before.has(p.id));
				if (created) loadDraftProfile(created.id);
			});
		});
	}
	function onDelete(id: string): void {
		if (actionLocked || !canDelete) return; // core guards last-profile; UI guard here too
		guardDiscard(() => {
			void commitStructuralMutation({ type: 'delete-profile', id }, (authority) => {
				applyStorageAuthority(authority);
				if (!authority.profiles.some((p) => p.id === activeProfileId)) {
					loadDraftProfile(resolveProfileId(authority, null, null));
				}
			});
		});
	}

	function applyConfigToDraft(cfg: Config): void {
		if (actionLocked) return;
		const next = importedDraftValues(cfg);
		Object.assign(draftProfile, next.profile);
		draftGlobals = next.globals;
		profileGeneration++;
		globalsGeneration++;
		syncProfileDirty();
		syncGlobalsDirty();
	}
	function profileExport(): unknown {
		return exportProfileDraft($state.snapshot(draftGlobals), $state.snapshot(draftProfile));
	}

	function applyProfileText(text: string): void {
		if (!importLocked) profileImporter.importText(text);
	}

	function importProfileFile(file: File): Promise<void> {
		return importLocked ? Promise.resolve() : profileImporter.importFile(file);
	}

	function bundleExport(): unknown {
		return profilesToBundle($state.snapshot(pstate));
	}

	function bundleError(error: unknown): string {
		const code =
			typeof error === 'object' && error !== null && 'code' in error
				? (error as { code?: unknown }).code
				: undefined;
		return code === 'newer-version'
			? m.opt_bundle_newer({}, { locale })
			: m.opt_bundle_invalid_document({}, { locale });
	}

	/** Reset drafts only after worker ACK and reread local authority. */
	function adoptImportedAuthority(state: ProfilesState): void {
		if (state.revision < pstate.revision) return;
		pstate = state;
		activeProfileId = resolveProfileId(state, null, null);
		committedGlobals = structuredClone(state.globals);
		draftGlobals = structuredClone(state.globals);
		globalsDirty = false;
		loadDraftProfile(activeProfileId);
	}

	/** Rebase live storage updates without discarding untouched local drafts. */
	function applyStorageAuthority(state: ProfilesState): void {
		if (state.revision < pstate.revision) return;
		pstate = state;
		if (globalsDirty) {
			const rebased = rebaseGlobalsDraft(committedGlobals, draftGlobals, state.globals);
			committedGlobals = rebased.base;
			draftGlobals = rebased.draft;
			globalsDirty = rebased.dirty;
		} else {
			committedGlobals = structuredClone(state.globals);
			draftGlobals = structuredClone(state.globals);
		}
		if (!state.profiles.some((profile) => profile.id === activeProfileId)) {
			activeProfileId = resolveProfileId(state, null, null);
			loadDraftProfile(activeProfileId);
			return;
		}
		const freshProfile = state.profiles.find((profile) => profile.id === activeProfileId)!;
		if (hasProfileDraftChanges(committedProfile, draftProfile)) {
			const rebased = rebaseProfileDraft(committedProfile, draftProfile, freshProfile);
			committedProfile = rebased.base;
			draftProfile = rebased.draft;
			profileDirty = rebased.dirty;
		} else {
			committedProfile = structuredClone(freshProfile);
			draftProfile = structuredClone(freshProfile);
		}
	}

	function acceptStorageAuthority(state: ProfilesState): void {
		if (state.revision < pstate.revision) return;
		if (savePending) {
			saveCoordinator.defer(state);
			return;
		}
		if (structuralPending) {
			structuralCoordinator.defer(state);
			return;
		}
		bundleImporter.acceptStorageAuthority(state);
	}

	function importBundleFile(file: File): Promise<void> {
		if (importLocked) return Promise.resolve();
		return bundleImporter.importFile(file);
	}

	function toggleGlobalCapture(kind: 'toggle' | 'help'): void {
		if (capturing?.kind === kind) cancelCapture();
		else startCapture({ kind });
	}

	function toggleBindingCapture(action: Action, id: string): void {
		if (capturing?.kind === 'binding' && capturing.id === id) cancelCapture();
		else startCapture({ kind: 'binding', action, id });
	}

	function toggleActivationCapture(): void {
		if (editLocked) return;
		if (capturing?.kind === 'activation') cancelCapture();
		else startCapture({ kind: 'activation' });
	}

	function unbindActivation(): void {
		if (editLocked) return;
		setActivation(null);
	}

	$effect(() => {
		if (active) return;
		pendingModifierCode = null;
		capturing = null;
		pendingBind = null;
		pendingActivation = null;
		// Mutate only the open flags. Replacing either object here would make this
		// effect depend on the object it writes and loop while Settings is hidden.
		conflict.open = false;
		globalModal.open = false;
	});

	onMount(() => {
		void (async () => {
			try {
				acceptStorageAuthority(await readProfilesAuthority());
				ready = true;
			} catch (error) {
				mutationError = error instanceof Error ? error.message : String(error);
				console.error('padmonk: settings initialization failed:', error);
			}
		})();
		const unsubLayout = subscribeKeyboardLayout((map) => {
			layoutMap = map;
		});
		const unsub = onProfilesChanged(acceptStorageAuthority);

		const onKey = (e: KeyboardEvent): void => {
			const currentCapture = capturing;
			if (!active || editLocked || currentCapture === null) return;
			e.preventDefault();
			e.stopPropagation();
			if (e.code === 'Escape') {
				pendingModifierCode = null;
				return cancelCapture();
			}
			if (currentCapture.kind === 'toggle' || currentCapture.kind === 'help') {
				if (isModifierCode(e.code)) {
					if (!e.repeat) pendingModifierCode = e.code;
					return;
				}
				pendingModifierCode = null;
				return commitCombo(e);
			}
			if (currentCapture.kind === 'activation') return commitActivation(e.code);
			commitBinding(e.code);
		};
		const onKeyUp = (e: KeyboardEvent): void => {
			const currentCapture = capturing;
			if (!active || editLocked || !pendingModifierCode) return;
			if (
				(currentCapture?.kind === 'toggle' || currentCapture?.kind === 'help') &&
				e.code === pendingModifierCode
			) {
				e.preventDefault();
				e.stopPropagation();
				commitComboValue({
					code: pendingModifierCode,
					ctrl: false,
					alt: false,
					shift: false,
					meta: false,
				});
			}
		};
		const onMouse = (e: MouseEvent): void => {
			if (!active || editLocked) return;
			if (capturing?.kind === 'activation') {
				if (e.button === 0 && (e.target as Element)?.closest('button, .chip-x')) return;
				e.preventDefault();
				commitActivation('Mouse' + e.button);
				return;
			}
			if (capturing?.kind !== 'binding') return;
			if (e.button === 0 && (e.target as Element)?.closest('button, .chip-x')) return;
			e.preventDefault();
			commitBinding('Mouse' + e.button);
		};
		const onContextMenu = (e: MouseEvent): void => {
			if (!active || editLocked) return;
			if (capturing?.kind === 'binding' || capturing?.kind === 'activation') {
				e.preventDefault();
			}
		};
		const onWheel = (e: WheelEvent): void => {
			if (!active || editLocked) return;
			// Activation never accepts wheel; keep capture open without committing.
			if (capturing?.kind === 'activation') {
				e.preventDefault();
				return;
			}
			if (capturing?.kind !== 'binding') return;
			e.preventDefault();
			commitBinding(e.deltaY < 0 ? 'WheelUp' : 'WheelDown');
		};
		const onBeforeUnload = (e: BeforeUnloadEvent): void => {
			if (!globalsDirty && !profileDirty) return;
			e.preventDefault();
			e.returnValue = '';
		};

		window.addEventListener('keydown', onKey, true);
		window.addEventListener('keyup', onKeyUp, true);
		window.addEventListener('mousedown', onMouse, true);
		window.addEventListener('contextmenu', onContextMenu, true);
		window.addEventListener('wheel', onWheel, { capture: true, passive: false });
		window.addEventListener('beforeunload', onBeforeUnload);
		return () => {
			onImportPendingChange(false);
			onSavePendingChange(false);
			onStructuralPendingChange(false);
			unsubLayout();
			unsub();
			if (savedTimer) clearTimeout(savedTimer);
			window.removeEventListener('keydown', onKey, true);
			window.removeEventListener('keyup', onKeyUp, true);
			window.removeEventListener('mousedown', onMouse, true);
			window.removeEventListener('contextmenu', onContextMenu, true);
			window.removeEventListener('wheel', onWheel, true);
			window.removeEventListener('beforeunload', onBeforeUnload);
		};
	});
</script>

<ConflictDialog
	open={conflict.open}
	{locale}
	inputLabel={conflict.inputLabel}
	currentActionKey={conflict.currentActionKey}
	newActionKey={conflict.newActionKey}
	onConfirm={confirmConflict}
	onCancel={cancelConflict}
/>
<GlobalShortcutModal
	open={globalModal.open}
	{locale}
	inputLabel={globalModal.inputLabel}
	comboKind={globalModal.comboKind}
	onClose={closeGlobalModal}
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

{#if mutationError}
	<div
		role="alert"
		class="border-pad-danger-border text-pad-danger mb-4 rounded-md border bg-transparent px-3 py-2 text-sm"
	>
		⚠ {mutationError}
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
	capturing={capturing?.kind === 'toggle' || capturing?.kind === 'help' ? capturing.kind : null}
	onEnabledChange={setEnabled}
	onShowHudChange={setShowHud}
	onLocaleChange={setLocale}
	onToggleCapture={toggleGlobalCapture}
	onSave={saveGlobal}
/>

<section class="pad-panel-bg border-pad-border rounded-md border p-4">
	<div class="mb-3 flex items-center justify-between gap-3">
		<h2 class="text-pad-muted text-sm font-normal tracking-widest uppercase">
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
		{onRename}
		{onAdd}
		{onDuplicate}
		{onDelete}
		{canDelete}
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
	<BindingsEditor
		bindings={draftProfile.bindings}
		{locale}
		{layoutMap}
		disabled={editLocked}
		capturingId={capturing?.kind === 'binding' ? capturing.id : null}
		onToggleCapture={toggleBindingCapture}
		onUnbind={unbind}
	/>
	<AimSettingsPanel
		config={draftConfig}
		profile={draftProfile}
		{locale}
		{layoutMap}
		disabled={editLocked}
		capturingActivation={capturing?.kind === 'activation'}
		onNumberChange={setNumber}
		onBooleanChange={setBool}
		onToggleActivationCapture={toggleActivationCapture}
		onUnbindActivation={unbindActivation}
		onModeChange={setMouseLStickMode}
	/>
	<ImportExportPanel
		{locale}
		{ready}
		locked={importLocked}
		{profileExport}
		{bundleExport}
		onApplyProfileText={applyProfileText}
		onProfileFile={(file) => void importProfileFile(file)}
		onBundleFile={(file) => void importBundleFile(file)}
	/>
</section>
