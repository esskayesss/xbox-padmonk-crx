<script lang="ts">
	// Page 2 — Game → Profile mapping. Worker authority remains source of truth.
	import { onMount } from 'svelte';
	import { m } from '../core/i18n';
	import { prettifySlug } from '../core/labels';
	import { normalizeProfilesState, type ProfilesState } from '../core/profiles';
	import {
		refreshGameMetadata,
		type RefreshGameMetadataResult,
	} from '../shared/game-metadata-refresh-protocol';
	import { mutateProfiles, readProfilesAuthority } from '../shared/profiles-mutation-client';
	import { onProfilesChanged } from '../shared/profiles-storage';
	import { runBulkRefreshQueue } from './bulk-refresh-queue';
	import {
		gameDetailsUrl,
		gameLaunchUrl,
		isRefreshableGameId,
		refreshUiStateFromResult,
		summarizeBulkRefreshResults,
		type BulkRefreshSummary,
		type RefreshUiState,
	} from './mapping-page-helpers';
	import { invalidateRefreshEntry } from './mapping-page-refresh';
	import RefreshMorphIcon from './RefreshMorphIcon.svelte';
	import RemoveGameDialog from './RemoveGameDialog.svelte';
	import ResetAllMappingsDialog from './ResetAllMappingsDialog.svelte';

	let {
		disabled = false,
		importPending = false,
		onPendingChange = () => {},
	}: {
		disabled?: boolean;
		importPending?: boolean;
		onPendingChange?: (pending: boolean) => void;
	} = $props();

	const GLOBAL_SENTINEL = '';
	const ICON_BUTTON_CLASS =
		'text-pad-muted hover:text-pad-accent focus-visible:ring-pad-accent inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-40';
	const PLAY_BUTTON_CLASS =
		'border-pad-accent/50 bg-pad-green/20 text-pad-accent hover:bg-pad-green/35 focus-visible:ring-pad-accent inline-flex h-8 w-16 cursor-pointer items-center justify-center gap-1 rounded-md border px-1 text-2xs font-semibold tracking-wide uppercase focus-visible:outline-none focus-visible:ring-2';

	type RemoveTarget = { productId: string; name: string };
	type RefreshTask = { productId: string; generation: number };

	let pstate = $state<ProfilesState>(normalizeProfilesState(undefined));
	let mutationError = $state<string | null>(null);
	let ready = $state(false);
	let refreshStates = $state<Record<string, RefreshUiState>>({});
	let refreshGenerations = $state<Record<string, number>>({});
	let failedCoverUrls = $state<Record<string, string>>({});
	let removeTarget = $state<RemoveTarget | null>(null);
	let removalPending = $state(false);
	let removalError = $state<string | null>(null);
	let bulkRunning = $state(false);
	let bulkCancelled = $state(false);
	let bulkDone = $state(0);
	let bulkTotal = $state(0);
	let bulkSummary = $state<BulkRefreshSummary | null>(null);
	let resetAllOpen = $state(false);
	let resetAllPending = $state(false);
	let resetAllError = $state<string | null>(null);
	let rowMutationPending = $state(false);
	let mappingHeading = $state<HTMLHeadingElement | null>(null);

	const locale = $derived(pstate.globals.locale);
	const profiles = $derived(pstate.profiles);
	const globalName = $derived(
		profiles.find((p) => p.id === pstate.globalDefaultProfileId)?.name ?? '',
	);
	const parentLocked = $derived(
		!ready || disabled || importPending || removalPending || resetAllPending || rowMutationPending,
	);
	const rowMutationsDisabled = $derived(parentLocked || bulkRunning);
	const hasRefreshingRows = $derived(
		Object.values(refreshStates).some((state) => state === 'refreshing'),
	);
	const assignedCount = $derived(Object.keys(pstate.gameDefaults).length);

	const rows = $derived(
		Object.entries(pstate.seenGames)
			.map(([productId, game]) => ({
				productId,
				name: game.name.trim() || prettifySlug(game.slug) || productId,
				imageUrl: game.imageUrl ?? '',
				lastSeen: game.lastSeen,
				profileId: pstate.gameDefaults[productId] ?? GLOBAL_SENTINEL,
				refreshable: isRefreshableGameId(productId),
				url: gameDetailsUrl(productId, game),
				launchUrl: gameLaunchUrl(productId, game),
			}))
			.sort((a, b) => b.lastSeen - a.lastSeen),
	);
	const refreshableRows = $derived(rows.filter((row) => row.refreshable));

	function invalidateRefresh(productId: string): void {
		const next = invalidateRefreshEntry(refreshGenerations, refreshStates, productId);
		refreshGenerations = next.refreshGenerations;
		refreshStates = next.refreshStates;
	}

	function invalidateRemovedRefreshes(next: ProfilesState): void {
		for (const productId of Object.keys(pstate.seenGames)) {
			if (!next.seenGames[productId]) invalidateRefresh(productId);
		}
	}

	function adoptAuthority(state: ProfilesState): void {
		if (state.revision < pstate.revision) return;
		invalidateRemovedRefreshes(state);
		pstate = state;
	}

	function setRefreshState(productId: string, state: RefreshUiState): void {
		refreshStates = { ...refreshStates, [productId]: state };
	}

	function refreshGenerationCurrent(productId: string, generation: number): boolean {
		return refreshGenerations[productId] === generation;
	}

	function refreshStillCurrent(productId: string, generation: number): boolean {
		return (
			refreshGenerationCurrent(productId, generation) && pstate.seenGames[productId] !== undefined
		);
	}

	function refreshRowClass(status: RefreshUiState): string {
		switch (status) {
			case 'refreshing':
				return 'pad-mapping-row-refreshing motion-safe:animate-pulse';
			case 'updated':
			case 'current':
				return '';
			case 'no-cover':
			case 'timeout':
			case 'failed':
				return 'pad-mapping-row-error';
			case 'idle':
				return '';
		}
	}

	function refreshStatusLabel(status: RefreshUiState): string {
		switch (status) {
			case 'refreshing':
				return m.opt_mapping_refreshing({}, { locale });
			case 'updated':
				return m.opt_mapping_refresh_updated({}, { locale });
			case 'current':
				return m.opt_mapping_refresh_current({}, { locale });
			case 'no-cover':
				return m.opt_mapping_refresh_no_cover({}, { locale });
			case 'timeout':
				return m.opt_mapping_refresh_timeout({}, { locale });
			case 'failed':
				return m.opt_mapping_refresh_failed({}, { locale });
			case 'idle':
				return '';
		}
	}

	async function rereadAuthority(): Promise<void> {
		adoptAuthority(await readProfilesAuthority());
	}

	async function reconcileMutation(
		command:
			| { type: 'set-game-default'; productId: string; profileId: string }
			| { type: 'clear-game-default'; productId: string }
			| { type: 'set-global-default'; profileId: string },
	): Promise<void> {
		if (rowMutationsDisabled) return;
		rowMutationPending = true;
		try {
			const response = await mutateProfiles(command);
			if (!response.ok) {
				mutationError = response.error;
				console.error('padmonk: mapping profiles mutation failed:', response.error);
			}
			try {
				await rereadAuthority();
				if (response.ok) mutationError = null;
			} catch (error) {
				mutationError = error instanceof Error ? error.message : String(error);
				console.error('padmonk: mapping profiles reload failed:', error);
			}
		} finally {
			rowMutationPending = false;
		}
	}

	async function onChange(productId: string, value: string): Promise<void> {
		await reconcileMutation(
			value === GLOBAL_SENTINEL
				? { type: 'clear-game-default', productId }
				: { type: 'set-game-default', productId, profileId: value },
		);
	}

	async function onReset(productId: string): Promise<void> {
		await reconcileMutation({ type: 'clear-game-default', productId });
	}

	async function onChangeGlobal(value: string): Promise<void> {
		await reconcileMutation({ type: 'set-global-default', profileId: value });
	}

	function beginRefresh(productId: string): RefreshTask | null {
		if (!pstate.seenGames[productId] || !isRefreshableGameId(productId)) return null;
		const generation = (refreshGenerations[productId] ?? 0) + 1;
		refreshGenerations = { ...refreshGenerations, [productId]: generation };
		setRefreshState(productId, 'refreshing');
		return { productId, generation };
	}

	async function performRefresh(task: RefreshTask): Promise<RefreshGameMetadataResult> {
		let result: RefreshGameMetadataResult;
		try {
			result = await refreshGameMetadata(task.productId);
		} catch (error) {
			result = {
				status: 'failed',
				message: error instanceof Error ? error.message : String(error),
			};
		}
		try {
			await rereadAuthority();
		} catch (error) {
			mutationError = error instanceof Error ? error.message : String(error);
			console.error('padmonk: mapping refresh authority reload failed:', error);
		}
		if (refreshStillCurrent(task.productId, task.generation)) {
			const state = refreshUiStateFromResult(result);
			setRefreshState(task.productId, state);
		}
		return result;
	}

	async function onRefresh(productId: string): Promise<void> {
		if (rowMutationsDisabled || refreshStates[productId] === 'refreshing') return;
		const task = beginRefresh(productId);
		if (!task) return;
		await performRefresh(task);
	}

	async function onBulkRefresh(): Promise<void> {
		if (parentLocked || bulkRunning || hasRefreshingRows || refreshableRows.length === 0) return;
		const productIds = refreshableRows.map((row) => row.productId);
		const startedTasks = new Map<number, RefreshTask>();
		bulkRunning = true;
		bulkCancelled = false;
		bulkDone = 0;
		bulkTotal = productIds.length;
		bulkSummary = null;
		const results = await runBulkRefreshQueue(
			productIds,
			async (productId, index): Promise<RefreshGameMetadataResult> => {
				const task = beginRefresh(productId);
				if (!task) {
					return { status: 'failed', message: 'Game is no longer available for refresh.' };
				}
				startedTasks.set(index, task);
				return performRefresh(task);
			},
			{
				isCancelled: () => bulkCancelled,
				onProgress: ({ completed, result, index }) => {
					bulkDone = completed;
					const task = startedTasks.get(index);
					if (
						result.status === 'rejected' &&
						task &&
						refreshStillCurrent(task.productId, task.generation)
					) {
						setRefreshState(task.productId, 'failed');
					}
				},
			},
		);
		bulkSummary = summarizeBulkRefreshResults(results);
		bulkRunning = false;
	}

	function cancelBulkRefresh(): void {
		if (bulkRunning) bulkCancelled = true;
	}

	function hasUsableCover(productId: string, imageUrl: string): boolean {
		return Boolean(imageUrl) && failedCoverUrls[productId] !== imageUrl;
	}

	function onCoverError(productId: string, imageUrl: string): void {
		failedCoverUrls = { ...failedCoverUrls, [productId]: imageUrl };
	}

	function requestRemove(productId: string, name: string): void {
		if (rowMutationsDisabled || !pstate.seenGames[productId]) return;
		removalError = null;
		removeTarget = { productId, name };
	}

	function closeRemoveDialog(): void {
		if (removalPending) return;
		removeTarget = null;
		removalError = null;
	}

	async function confirmRemove(): Promise<void> {
		const target = removeTarget;
		if (!target || rowMutationsDisabled || !pstate.seenGames[target.productId]) return;
		removalPending = true;
		removalError = null;
		try {
			invalidateRefresh(target.productId);
			const response = await mutateProfiles({
				type: 'remove-seen-game',
				productId: target.productId,
			});
			if (!response.ok) {
				removalError = response.error;
				try {
					await rereadAuthority();
				} catch (error) {
					console.error('padmonk: mapping removal reload failed:', error);
				}
				return;
			}
			try {
				await rereadAuthority();
			} catch (error) {
				mutationError = error instanceof Error ? error.message : String(error);
				console.error('padmonk: mapping removal authority reload failed:', error);
			}
			removeTarget = null;
			removalError = null;
		} finally {
			removalPending = false;
		}
	}

	function requestResetAll(): void {
		if (parentLocked || bulkRunning || assignedCount === 0) return;
		resetAllError = null;
		resetAllOpen = true;
	}

	function closeResetAllDialog(): void {
		if (resetAllPending) return;
		resetAllOpen = false;
		resetAllError = null;
	}

	async function confirmResetAll(): Promise<void> {
		if (parentLocked || bulkRunning || assignedCount === 0) return;
		resetAllPending = true;
		resetAllError = null;
		const response = await mutateProfiles({ type: 'clear-all-game-defaults' });
		if (!response.ok) {
			resetAllError = response.error;
			resetAllPending = false;
			return;
		}
		try {
			await rereadAuthority();
			resetAllOpen = false;
		} catch (error) {
			resetAllError = error instanceof Error ? error.message : String(error);
			console.error('padmonk: bulk reset authority reload failed:', error);
		}
		resetAllPending = false;
	}

	$effect(() => {
		onPendingChange(bulkRunning || removalPending || resetAllPending || rowMutationPending);
	});

	$effect(() => {
		if (!removalPending && removeTarget && !pstate.seenGames[removeTarget.productId]) {
			removeTarget = null;
			removalError = null;
		}
	});

	onMount(() => {
		void (async () => {
			try {
				await rereadAuthority();
				ready = true;
			} catch (error) {
				mutationError = error instanceof Error ? error.message : String(error);
				console.error('padmonk: mapping initialization failed:', error);
			}
		})();
		const unsub = onProfilesChanged(adoptAuthority);
		return () => {
			unsub();
			onPendingChange(false);
		};
	});
</script>

<h1 bind:this={mappingHeading} tabindex="-1" class="text-pad-accent m-0 text-xl">
	{m.opt_mapping_title({}, { locale })}
</h1>
<p class="text-pad-muted mt-1 mb-1">{m.opt_mapping_intro({}, { locale })}</p>
<p class="text-pad-muted mb-4 text-sm">{m.opt_mapping_guide({}, { locale })}</p>
{#if mutationError}
	<div
		role="alert"
		class="border-pad-danger-border text-pad-danger mb-4 rounded-md border bg-transparent px-3 py-2 text-sm"
	>
		⚠ {mutationError}
	</div>
{/if}

<div
	class="mb-3 flex flex-wrap items-center gap-2"
	role="group"
	aria-label={m.opt_mapping_bulk_actions({}, { locale })}
>
	<button
		type="button"
		class="border-pad-border text-pad-text hover:text-pad-accent cursor-pointer rounded-md border px-3 py-2 text-sm font-semibold focus-visible:ring-pad-accent focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-40"
		disabled={parentLocked || bulkRunning || hasRefreshingRows || refreshableRows.length === 0}
		onclick={onBulkRefresh}
	>
		{m.opt_mapping_bulk_refresh({}, { locale })}
	</button>
	<button
		type="button"
		class="border-pad-border text-pad-text hover:text-pad-accent cursor-pointer rounded-md border px-3 py-2 text-sm font-semibold focus-visible:ring-pad-accent focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-40"
		disabled={parentLocked || bulkRunning || assignedCount === 0}
		onclick={requestResetAll}
	>
		{m.opt_mapping_bulk_reset({}, { locale })}
	</button>
	{#if bulkRunning}
		<span class="text-pad-muted text-sm" aria-live="polite">
			{m.opt_mapping_bulk_progress({ done: bulkDone, total: bulkTotal }, { locale })}
		</span>
		<button
			type="button"
			class="text-pad-muted hover:text-pad-accent cursor-pointer rounded-md px-2 py-1 text-sm focus-visible:ring-pad-accent focus-visible:outline-none focus-visible:ring-2"
			disabled={bulkCancelled}
			onclick={cancelBulkRefresh}
		>
			{m.opt_mapping_bulk_cancel({}, { locale })}
		</button>
	{:else if bulkSummary}
		<span class="text-pad-muted text-sm" aria-live="polite">
			{m.opt_mapping_bulk_summary(bulkSummary, { locale })}
			{#if bulkSummary.cancelled > 0}
				{m.opt_mapping_bulk_cancelled({ count: bulkSummary.cancelled }, { locale })}
			{/if}
		</span>
	{/if}
</div>

{#if rows.length === 0}
	<p class="text-pad-muted mb-4 text-sm">{m.opt_mapping_empty({}, { locale })}</p>
{/if}
<section
	class="pad-panel-bg border-pad-border min-w-0 overflow-hidden rounded-md border"
	data-mapping-table
>
	<table class="w-full table-fixed border-collapse text-sm">
		<colgroup>
			<col class="w-[52%] sm:w-[54%]" />
			<col class="w-[24%]" />
			<col class="w-[24%] sm:w-[18%]" />
		</colgroup>
		<thead>
			<tr class="text-pad-muted border-pad-border border-b text-left">
				<th class="px-2 py-2.5 font-normal tracking-widest uppercase sm:px-4"
					>{m.opt_mapping_col_game({}, { locale })}</th
				>
				<th class="px-2 py-2.5 font-normal tracking-widest uppercase sm:px-4"
					>{m.opt_mapping_col_profile({}, { locale })}</th
				>
				<th
					class="pb-2.5 pl-1 pr-2 pt-2.5 text-right font-normal tracking-widest uppercase sm:pl-2 sm:pr-2"
				>
					<span class="sr-only sm:not-sr-only">{m.opt_mapping_col_actions({}, { locale })}</span>
				</th>
			</tr>
		</thead>
		<tbody>
			<tr class="bg-pad-bg-2/40 border-pad-border border-b-2">
				<td class="px-2 py-2.5 sm:px-4"
					><span class="text-pad-accent font-semibold tracking-wide uppercase"
						>{m.opt_mapping_global_row({}, { locale })}</span
					></td
				>
				<td class="px-2 py-2.5 sm:px-4">
					<select
						class="pad-number w-full min-w-0 max-w-full rounded-sm px-2 py-1 text-sm"
						aria-label={m.opt_mapping_global_select_aria({}, { locale })}
						value={pstate.globalDefaultProfileId}
						disabled={rowMutationsDisabled}
						onchange={(e) => onChangeGlobal(e.currentTarget.value)}
					>
						{#each profiles as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
					</select>
				</td>
				<td class="pb-2.5 pl-1 pr-2 pt-2.5 sm:pl-2 sm:pr-2"></td>
			</tr>
			{#each rows as row (row.productId)}
				<tr
					class={`border-pad-chip border-b last:border-b-0 ${refreshRowClass(refreshStates[row.productId] ?? 'idle')}`}
					data-mapping-row={row.productId}
					data-refresh-state={refreshStates[row.productId] ?? 'idle'}
				>
					<td class="px-2 py-2.5 sm:px-4">
						<div class="grid min-w-0 grid-cols-mapping-game items-center gap-2">
							{#if row.launchUrl}
								<a
									data-play-slot
									href={row.launchUrl}
									target="_blank"
									rel="noopener"
									aria-label={m.opt_mapping_play_aria({ game: row.name }, { locale })}
									title={m.opt_mapping_play_title({}, { locale })}
									class={PLAY_BUTTON_CLASS}
								>
									<svg
										viewBox="0 0 24 24"
										fill="currentColor"
										class="h-4 w-4 shrink-0"
										aria-hidden="true"><path d="m8 5 11 7-11 7V5Z" /></svg
									>
									<span>{m.opt_mapping_play_title({}, { locale })}</span>
								</a>
							{:else}
								<span data-play-slot class={`${PLAY_BUTTON_CLASS} invisible`} aria-hidden="true"
								></span>
							{/if}
							{#if hasUsableCover(row.productId, row.imageUrl)}
								<img
									src={row.imageUrl}
									alt=""
									class="border-pad-chip h-10 w-[30px] shrink-0 rounded-xs border object-cover"
									loading="lazy"
									onerror={() => onCoverError(row.productId, row.imageUrl)}
								/>
							{:else}
								<div
									class="border-pad-chip text-pad-muted flex h-10 w-[30px] shrink-0 items-center justify-center rounded-xs border"
									role="img"
									aria-label={m.opt_mapping_cover_placeholder({ game: row.name }, { locale })}
								>
									<svg
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										stroke-width="2"
										class="h-4 w-4"
										aria-hidden="true"
										><path
											d="m3 3 18 18M10.5 5H19a2 2 0 0 1 2 2v8.5M3 17V7a2 2 0 0 1 2-2h1.5M3 17l4-4 3 3 2-2 3 3M14 9h.01"
										/></svg
									>
								</div>
							{/if}
							{#if row.url}
								<a
									href={row.url}
									target="_blank"
									rel="noopener"
									aria-label={m.opt_mapping_open_aria({ game: row.name }, { locale })}
									title={row.name}
									class="text-pad-text/85 hover:text-pad-accent block min-w-0 max-w-full flex-1 truncate font-semibold focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current"
									>{row.name}</a
								>
							{:else}
								<span
									title={row.name}
									class="text-pad-text/85 block min-w-0 max-w-full flex-1 truncate font-semibold"
									>{row.name}</span
								>
							{/if}
						</div>
					</td>
					<td class="px-2 py-2.5 sm:px-4">
						<div
							class="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center gap-1"
							data-profile-cell
						>
							<select
								class="pad-number w-full min-w-0 max-w-full rounded-sm px-2 py-1 text-sm"
								aria-label={m.opt_mapping_select_aria({ game: row.name }, { locale })}
								value={row.profileId}
								disabled={rowMutationsDisabled}
								onchange={(e) => onChange(row.productId, e.currentTarget.value)}
							>
								<option value={GLOBAL_SENTINEL}
									>{m.opt_mapping_global_default({ profile: globalName }, { locale })}</option
								>
								{#each profiles as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
							</select>
							{#if row.profileId !== GLOBAL_SENTINEL}
								<button
									data-reset-slot
									type="button"
									class={ICON_BUTTON_CLASS}
									aria-label={m.opt_mapping_reset_aria({ game: row.name }, { locale })}
									title={m.opt_mapping_reset_title({}, { locale })}
									disabled={rowMutationsDisabled}
									onclick={() => onReset(row.productId)}
								>
									<svg
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										stroke-width="2"
										class="h-4 w-4"
										aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5" /></svg
									>
								</button>
							{:else}
								<span data-reset-slot class="invisible h-8 w-8" aria-hidden="true"></span>
							{/if}
						</div>
					</td>
					<td class="pb-2.5 pl-1 pr-2 pt-2.5 sm:pl-2 sm:pr-2" data-actions-cell>
						<div
							class="grid grid-cols-[2rem_2rem] items-center justify-end gap-1"
							data-actions-slots
						>
							{#if row.refreshable}
								<button
									type="button"
									class={ICON_BUTTON_CLASS}
									aria-label={m.opt_mapping_refresh_aria({ game: row.name }, { locale })}
									title={m.opt_mapping_refresh_title({}, { locale })}
									disabled={rowMutationsDisabled || refreshStates[row.productId] === 'refreshing'}
									onclick={() => onRefresh(row.productId)}
								>
									<RefreshMorphIcon state={refreshStates[row.productId] ?? 'idle'} />
								</button>
							{:else}
								<span class="invisible h-8 w-8" aria-hidden="true"></span>
							{/if}
							<button
								type="button"
								class={ICON_BUTTON_CLASS}
								aria-label={m.opt_mapping_remove_aria({ game: row.name }, { locale })}
								title={m.opt_mapping_remove_title({}, { locale })}
								disabled={rowMutationsDisabled}
								onclick={() => requestRemove(row.productId, row.name)}
							>
								<svg
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									stroke-width="2"
									class="h-4 w-4"
									aria-hidden="true"
									><path
										d="M10 11v6m4-6v6m5-11v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"
									/></svg
								>
							</button>
						</div>
						<span data-refresh-status class="sr-only" aria-live="polite" aria-atomic="true"
							>{refreshStatusLabel(refreshStates[row.productId] ?? 'idle')}</span
						>
					</td>
				</tr>
			{/each}
		</tbody>
	</table>
</section>

<RemoveGameDialog
	open={removeTarget !== null}
	{locale}
	game={removeTarget?.name ?? ''}
	pending={removalPending}
	error={removalError}
	onConfirm={confirmRemove}
	onCancel={closeRemoveDialog}
/>
<ResetAllMappingsDialog
	open={resetAllOpen}
	{locale}
	count={assignedCount}
	pending={resetAllPending}
	error={resetAllError}
	fallbackFocus={mappingHeading}
	onConfirm={confirmResetAll}
	onCancel={closeResetAllDialog}
/>
