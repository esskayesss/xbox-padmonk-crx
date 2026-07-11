<script lang="ts">
	// Page 2 — Game → Profile mapping (plan §7.2).
	//
	// Self-contained like SettingsPage: loads its own ProfilesState, subscribes to
	// `onProfilesChanged`, and commits durable changes through worker mutations.
	// One row per entry in `seenGames` (sorted by lastSeen desc), each pairing the
	// captured game name with a native <select> that sets/clears that game's
	// per-game default (`gameDefaults[productId]`). A reset glyph reverts a row to
	// the global default; it is disabled when the row has no override.
	import { onMount } from 'svelte';
	import { m } from '../core/i18n';
	import { prettifySlug } from '../core/labels';
	import { normalizeProfilesState, type ProfilesState } from '../core/profiles';
	import { mutateProfiles, readProfilesAuthority } from '../shared/profiles-mutation-client';
	import { onProfilesChanged } from '../shared/profiles-storage';

	let { disabled = false, importPending = false }: { disabled?: boolean; importPending?: boolean } =
		$props();

	// Sentinel <select> value meaning "no per-game override → fall to global default".
	const GLOBAL_SENTINEL = '';

	let pstate = $state<ProfilesState>(normalizeProfilesState(undefined));
	let mutationError = $state<string | null>(null);
	let ready = $state(false);

	// Display locale tracks the stored globals so copy matches the rest of Options.
	const locale = $derived(pstate.globals.locale);
	const profiles = $derived(pstate.profiles);

	// The profile the global default currently resolves to — surfaced both in the
	// dedicated Global row and inside each game's "Global (…)" sentinel option so the
	// fallback target is never a mystery.
	const globalName = $derived(
		profiles.find((p) => p.id === pstate.globalDefaultProfileId)?.name ?? '',
	);

	// seenGames ⋈ gameDefaults → rows, most-recently-seen first.
	const rows = $derived(
		Object.entries(pstate.seenGames)
			.map(([productId, game]) => ({
				productId,
				// name floor: captured name -> prettified slug -> productId (never blank).
				name: game.name.trim() || prettifySlug(game.slug) || productId,
				imageUrl: game.imageUrl ?? '',
				lastSeen: game.lastSeen,
				profileId: pstate.gameDefaults[productId] ?? GLOBAL_SENTINEL,
			}))
			.sort((a, b) => b.lastSeen - a.lastSeen),
	);

	function adoptAuthority(state: ProfilesState): void {
		if (state.revision >= pstate.revision) pstate = state;
	}

	async function reconcileMutation(
		command:
			| { type: 'set-game-default'; productId: string; profileId: string }
			| { type: 'clear-game-default'; productId: string }
			| { type: 'set-global-default'; profileId: string },
	): Promise<void> {
		// UI-disabled is insufficient: mounted hidden page handlers can be invoked.
		if (!ready || disabled || importPending) return;
		const response = await mutateProfiles(command);
		if (response.ok) {
			mutationError = null;
			try {
				adoptAuthority(await readProfilesAuthority());
			} catch (error) {
				mutationError = error instanceof Error ? error.message : String(error);
				console.error('padmonk: mapping profiles refresh failed:', error);
			}
			return;
		}
		mutationError = response.error;
		console.error('padmonk: mapping profiles mutation failed:', response.error);
		try {
			adoptAuthority(await readProfilesAuthority());
		} catch (error) {
			console.error('padmonk: mapping profiles reload failed:', error);
		}
	}

	/** Apply a <select> change: a profile id sets the default; sentinel clears it. */
	async function onChange(productId: string, value: string): Promise<void> {
		await reconcileMutation(
			value === GLOBAL_SENTINEL
				? { type: 'clear-game-default', productId }
				: { type: 'set-game-default', productId, profileId: value },
		);
	}

	/** Reset a row to the global default (drop its per-game override). */
	async function onReset(productId: string): Promise<void> {
		await reconcileMutation({ type: 'clear-game-default', productId });
	}

	/** Set global default profile — fallback every unmapped game uses. */
	async function onChangeGlobal(value: string): Promise<void> {
		await reconcileMutation({ type: 'set-global-default', profileId: value });
	}

	onMount(() => {
		void (async () => {
			try {
				adoptAuthority(await readProfilesAuthority());
				ready = true;
			} catch (error) {
				mutationError = error instanceof Error ? error.message : String(error);
				console.error('padmonk: mapping initialization failed:', error);
			}
		})();
		return onProfilesChanged(adoptAuthority);
	});
</script>

<h1 class="text-pad-accent m-0 text-xl">{m.opt_mapping_title({}, { locale })}</h1>
<p class="text-pad-muted mt-1 mb-4">{m.opt_mapping_intro({}, { locale })}</p>
{#if mutationError}
	<div
		role="alert"
		class="border-pad-danger-border text-pad-danger mb-4 rounded-md border bg-transparent px-3 py-2 text-sm"
	>
		⚠ {mutationError}
	</div>
{/if}

{#if rows.length === 0}
	<p class="text-pad-muted mb-4 text-sm">{m.opt_mapping_empty({}, { locale })}</p>
{/if}
<section class="pad-panel-bg border-pad-border overflow-hidden rounded-md border">
	<table class="w-full border-collapse text-sm">
		<thead>
			<tr class="text-pad-muted border-pad-border border-b text-left">
				<th class="px-4 py-2.5 font-normal tracking-widest uppercase"
					>{m.opt_mapping_col_game({}, { locale })}</th
				>
				<th class="px-4 py-2.5 font-normal tracking-widest uppercase"
					>{m.opt_mapping_col_profile({}, { locale })}</th
				>
				<th class="w-16 px-4 py-2.5 text-center font-normal tracking-widest uppercase"
					>{m.opt_mapping_col_reset({}, { locale })}</th
				>
			</tr>
		</thead>
		<tbody>
			<!-- Global default row: the fallback every unmapped game resolves to. -->
			<tr class="bg-pad-bg-2/40 border-pad-border border-b-2">
				<td class="px-4 py-2.5">
					<span class="text-pad-accent font-semibold tracking-wide uppercase"
						>{m.opt_mapping_global_row({}, { locale })}</span
					>
				</td>
				<td class="px-4 py-2.5">
					<select
						class="pad-number rounded-sm px-2 py-1 text-sm"
						aria-label={m.opt_mapping_global_select_aria({}, { locale })}
						value={pstate.globalDefaultProfileId}
						disabled={!ready || disabled || importPending}
						onchange={(e) => onChangeGlobal(e.currentTarget.value)}
					>
						{#each profiles as p (p.id)}
							<option value={p.id}>{p.name}</option>
						{/each}
					</select>
				</td>
				<td class="px-4 py-2.5 text-center"></td>
			</tr>
			{#each rows as row (row.productId)}
				<tr class="border-pad-chip border-b last:border-b-0">
					<td class="px-4 py-2.5">
						<div class="flex items-center gap-2.5">
							{#if row.imageUrl}
								<img
									src={row.imageUrl}
									alt={row.name}
									class="border-pad-chip h-10 w-[30px] shrink-0 rounded-xs border object-cover"
									loading="lazy"
								/>
							{/if}
							<span class="text-pad-text/85 font-semibold">{row.name}</span>
						</div>
					</td>
					<td class="px-4 py-2.5">
						<select
							class="pad-number rounded-sm px-2 py-1 text-sm"
							aria-label={m.opt_mapping_select_aria({ game: row.name }, { locale })}
							value={row.profileId}
							disabled={!ready || disabled || importPending}
							onchange={(e) => onChange(row.productId, e.currentTarget.value)}
						>
							<option value={GLOBAL_SENTINEL}
								>{m.opt_mapping_global_default({ profile: globalName }, { locale })}</option
							>
							{#each profiles as p (p.id)}
								<option value={p.id}>{p.name}</option>
							{/each}
						</select>
					</td>
					<td class="px-4 py-2.5 text-center">
						{#if row.profileId !== GLOBAL_SENTINEL}
							<button
								type="button"
								class="text-pad-muted hover:text-pad-accent cursor-pointer text-base leading-none"
								aria-label={m.opt_mapping_reset_aria({ game: row.name }, { locale })}
								title={m.opt_mapping_col_reset({}, { locale })}
								disabled={!ready || disabled || importPending}
								onclick={() => onReset(row.productId)}>↺</button
							>
						{/if}
					</td>
				</tr>
			{/each}
		</tbody>
	</table>
</section>
