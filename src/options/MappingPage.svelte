<script lang="ts">
	// Page 2 — Game → Profile mapping (plan §7.2).
	//
	// Self-contained like SettingsPage: loads its own ProfilesState, subscribes to
	// `onProfilesChanged`, and writes durable changes through `writeProfilesState`.
	// One row per entry in `seenGames` (sorted by lastSeen desc), each pairing the
	// captured game name with a native <select> that sets/clears that game's
	// per-game default (`gameDefaults[productId]`). A reset glyph reverts a row to
	// the global default; it is disabled when the row has no override.
	import { onMount } from 'svelte';
	import { m } from '../core/i18n';
	import { prettifySlug } from '../core/labels';
	import {
		clearGameDefault,
		normalizeProfilesState,
		setGameDefault,
		setGlobalDefault,
		type ProfilesState,
	} from '../core/profiles';
	import {
		onProfilesChanged,
		readProfilesState,
		writeProfilesState,
	} from '../shared/profiles-storage';

	// Sentinel <select> value meaning "no per-game override → fall to global default".
	const GLOBAL_SENTINEL = '';

	let pstate = $state<ProfilesState>(normalizeProfilesState(undefined));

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

	/** Apply a <select> change: a profile id sets the default; the sentinel clears it. */
	function onChange(productId: string, value: string): void {
		const next =
			value === GLOBAL_SENTINEL
				? clearGameDefault(pstate, productId)
				: setGameDefault(pstate, productId, value);
		pstate = next;
		void writeProfilesState(next);
	}

	/** Reset a row to the global default (drop its per-game override). */
	function onReset(productId: string): void {
		const next = clearGameDefault(pstate, productId);
		pstate = next;
		void writeProfilesState(next);
	}

	/** Set the GLOBAL default profile — the fallback every unmapped game uses. */
	function onChangeGlobal(value: string): void {
		const next = setGlobalDefault(pstate, value);
		pstate = next;
		void writeProfilesState(next);
	}

	onMount(() => {
		void readProfilesState().then((s) => (pstate = s));
		return onProfilesChanged((s) => (pstate = s));
	});
</script>

<h1 class="text-pad-accent m-0 text-xl">{m.opt_mapping_title({}, { locale })}</h1>
<p class="text-pad-muted mt-1 mb-4">{m.opt_mapping_intro({}, { locale })}</p>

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
								onclick={() => onReset(row.productId)}>↺</button
							>
						{/if}
					</td>
				</tr>
			{/each}
		</tbody>
	</table>
</section>
