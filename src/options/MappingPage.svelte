<script lang="ts">
	// Page 2 — Game → Profile mapping over the shared OptionsStore authority.
	import { imageKindRank } from '../core/game-art';
	import { PRODUCT_ID_RE } from '../core/game-route';
	import { m } from '../core/i18n';
	import { prettifySlug } from '../core/labels';
	import { normalizeProfilesState, type ProfilesMutationCommand } from '../core/profiles';
	import { fetchDisplayCatalogMetadata } from '../shared/display-catalog';
	import { gameDetailsUrl, gameLaunchUrl } from './mapping-page-helpers';
	import type { OptionsStore } from './options-store.svelte';
	import ConfirmDialog from './ConfirmDialog.svelte';

	let { store, active = true }: { store: OptionsStore; active?: boolean } = $props();

	const GLOBAL_SENTINEL = '';
	const ICON_BUTTON_CLASS =
		'text-pad-muted hover:text-pad-accent focus-visible:ring-pad-accent inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-40';
	const PLAY_BUTTON_CLASS =
		'border-pad-accent/50 bg-pad-green/20 text-pad-accent hover:bg-pad-green/35 focus-visible:ring-pad-accent inline-flex h-8 w-16 cursor-pointer items-center justify-center gap-1 rounded-md border px-1 text-2xs font-semibold tracking-wide uppercase focus-visible:outline-none focus-visible:ring-2';
	const seed = normalizeProfilesState(undefined);

	let failedCoverUrls = $state<Record<string, string>>({});
	let removeTarget = $state.raw<{ productId: string; name: string } | null>(null);
	let resetAllOpen = $state(false);
	let dialogError = $state<string | null>(null);
	let mappingHeading = $state<HTMLHeadingElement | null>(null);
	const catalogAttempted = new Set<string>();
	let catalogBackfilling = false;

	const pstate = $derived(store.state ?? seed);
	const locale = $derived(store.locale);
	const profiles = $derived(pstate.profiles);
	const globalName = $derived(
		profiles.find((p) => p.id === pstate.globalDefaultProfileId)?.name ?? '',
	);
	const locked = $derived(!store.ready || store.pending);
	const assignedCount = $derived(Object.keys(pstate.gameDefaults).length);

	const rows = $derived(
		Object.entries(pstate.seenGames)
			.map(([productId, game]) => ({
				productId,
				name: game.name.trim() || prettifySlug(game.slug) || productId,
				imageUrl: game.imageUrl ?? '',
				lastSeen: game.lastSeen,
				profileId: pstate.gameDefaults[productId] ?? GLOBAL_SENTINEL,
				url: gameDetailsUrl(productId, game),
				launchUrl: gameLaunchUrl(productId, game),
			}))
			.sort((a, b) => b.lastSeen - a.lastSeen),
	);

	/** Row select: on failure the store re-reads, and the select snaps back to authority. */
	async function select(
		target: HTMLSelectElement,
		command: ProfilesMutationCommand,
		authority: () => string,
	): Promise<void> {
		if (locked) {
			target.value = authority();
			return;
		}
		const result = await store.mutate(command);
		if (!result.ok) target.value = authority();
	}

	function onChange(target: HTMLSelectElement, productId: string): Promise<void> {
		const value = target.value;
		return select(
			target,
			value === GLOBAL_SENTINEL
				? { type: 'clear-game-default', productId }
				: { type: 'set-game-default', productId, profileId: value },
			() => pstate.gameDefaults[productId] ?? GLOBAL_SENTINEL,
		);
	}

	function onChangeGlobal(target: HTMLSelectElement): Promise<void> {
		return select(
			target,
			{ type: 'set-global-default', profileId: target.value },
			() => pstate.globalDefaultProfileId,
		);
	}

	function onReset(productId: string): void {
		if (!locked) void store.mutate({ type: 'clear-game-default', productId });
	}

	function hasUsableCover(productId: string, imageUrl: string): boolean {
		return Boolean(imageUrl) && failedCoverUrls[productId] !== imageUrl;
	}

	function onCoverError(productId: string, imageUrl: string): void {
		failedCoverUrls = { ...failedCoverUrls, [productId]: imageUrl };
	}

	function requestRemove(productId: string, name: string): void {
		if (locked || !pstate.seenGames[productId]) return;
		dialogError = null;
		removeTarget = { productId, name };
	}

	function requestResetAll(): void {
		if (locked || assignedCount === 0) return;
		dialogError = null;
		resetAllOpen = true;
	}

	function closeDialogs(): void {
		if (store.pending) return;
		removeTarget = null;
		resetAllOpen = false;
		dialogError = null;
	}

	async function confirm(command: ProfilesMutationCommand): Promise<void> {
		if (locked) return;
		const result = await store.mutate(command, { reportError: false });
		if (!result.ok) {
			dialogError = result.error;
			return;
		}
		removeTarget = null;
		resetAllOpen = false;
		dialogError = null;
	}

	$effect(() => {
		// An external removal closes a stale dialog.
		if (!store.pending && removeTarget && !pstate.seenGames[removeTarget.productId]) {
			removeTarget = null;
			dialogError = null;
		}
	});

	$effect(() => {
		// Nothing left to reset (cleared elsewhere): the bulk-reset dialog is stale.
		if (!store.pending && resetAllOpen && assignedCount === 0) {
			resetAllOpen = false;
			dialogError = null;
		}
	});

	$effect(() => {
		// Leaving the page dismisses its modals.
		if (!active) closeDialogs();
	});

	$effect(() => {
		// Backfill older games missing official names or posters via one batched catalog lookup.
		if (!active || !store.ready || catalogBackfilling) return;
		const missing = Object.entries(pstate.seenGames)
			.filter(
				([productId, game]) =>
					PRODUCT_ID_RE.test(productId) &&
					!catalogAttempted.has(productId) &&
					(!game.name.trim() || game.imageKind !== 'poster'),
			)
			.map(([productId]) => productId);
		if (missing.length === 0) return;
		for (const id of missing) catalogAttempted.add(id);
		catalogBackfilling = true;
		void (async () => {
			try {
				const entries = await fetchDisplayCatalogMetadata(missing, {
					locale: typeof navigator !== 'undefined' ? navigator.language : undefined,
				});
				for (const [productId, entry] of entries) {
					const current = pstate.seenGames[productId];
					if (!current) continue;
					const observation: {
						name?: string;
						imageUrl?: string;
						imageKind?: 'poster' | 'tile' | 'hero';
						touchLastSeen: false;
					} = { touchLastSeen: false };
					let changed = false;
					if (entry.name && entry.name !== current.name) {
						observation.name = entry.name;
						changed = true;
					}
					if (
						entry.imageUrl &&
						entry.imageUrl !== current.imageUrl &&
						imageKindRank(entry.imageKind) >= imageKindRank(current.imageKind)
					) {
						observation.imageUrl = entry.imageUrl;
						observation.imageKind = entry.imageKind;
						changed = true;
					}
					if (!changed) continue;
					await store.mutate(
						{ type: 'observe-seen-game', productId, observation },
						{ reportError: false },
					);
				}
			} finally {
				catalogBackfilling = false;
			}
		})();
	});
</script>

<h1 bind:this={mappingHeading} tabindex="-1" class="text-pad-accent m-0 text-xl">
	{m.opt_mapping_title({}, { locale })}
</h1>
<p class="text-pad-muted mt-1 mb-1">{m.opt_mapping_intro({}, { locale })}</p>
<p class="text-pad-muted mb-4 text-sm">{m.opt_mapping_guide({}, { locale })}</p>
{#if store.error}
	<div
		role="alert"
		class="border-pad-danger-border text-pad-danger mb-4 rounded-md border bg-transparent px-3 py-2 text-sm"
	>
		⚠ {store.error}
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
		disabled={locked || assignedCount === 0}
		onclick={requestResetAll}
	>
		{m.opt_mapping_bulk_reset({}, { locale })}
	</button>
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
						disabled={locked}
						onchange={(e) => onChangeGlobal(e.currentTarget)}
					>
						{#each profiles as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
					</select>
				</td>
				<td class="pb-2.5 pl-1 pr-2 pt-2.5 sm:pl-2 sm:pr-2"></td>
			</tr>
			{#each rows as row (row.productId)}
				<tr class="border-pad-chip border-b last:border-b-0" data-mapping-row={row.productId}>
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
								disabled={locked}
								onchange={(e) => onChange(e.currentTarget, row.productId)}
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
									disabled={locked}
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
						<div class="grid grid-cols-[2rem] items-center justify-end gap-1" data-actions-slots>
							<button
								type="button"
								class={ICON_BUTTON_CLASS}
								aria-label={m.opt_mapping_remove_aria({ game: row.name }, { locale })}
								title={m.opt_mapping_remove_title({}, { locale })}
								disabled={locked}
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
					</td>
				</tr>
			{/each}
		</tbody>
	</table>
</section>

<ConfirmDialog
	open={removeTarget !== null}
	title={m.opt_mapping_remove_dialog_title({ game: removeTarget?.name ?? '' }, { locale })}
	body={m.opt_mapping_remove_dialog_body({ game: removeTarget?.name ?? '' }, { locale })}
	confirmLabel={m.opt_mapping_remove_confirm({}, { locale })}
	cancelLabel={m.opt_mapping_remove_cancel({}, { locale })}
	pending={store.pending}
	error={dialogError}
	fallbackFocus={mappingHeading}
	onConfirm={() =>
		removeTarget && confirm({ type: 'remove-seen-game', productId: removeTarget.productId })}
	onCancel={closeDialogs}
/>
<ConfirmDialog
	open={resetAllOpen}
	title={m.opt_mapping_bulk_reset_title({}, { locale })}
	body={m.opt_mapping_bulk_reset_body({ count: assignedCount }, { locale })}
	confirmLabel={m.opt_mapping_bulk_reset_confirm({}, { locale })}
	cancelLabel={m.opt_mapping_bulk_reset_cancel({}, { locale })}
	pending={store.pending}
	error={dialogError}
	fallbackFocus={mappingHeading}
	onConfirm={() => assignedCount > 0 && confirm({ type: 'clear-all-game-defaults' })}
	onCancel={closeDialogs}
/>
