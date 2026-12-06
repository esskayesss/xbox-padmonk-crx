<script lang="ts">
	// Passive HUD dock — bottom-left. Shows the padmonk icon, ON/OFF state, and
	// the real toggle + help combos as key hints. Click-safe: stops pointer/mouse
	// events from reaching the page (legacy parity; P6 also checks composedPath).
	//
	// Colors come ONLY from theme tokens (text-pad-*, bg-pad-*) — no inline hex.
	// Optional bottom-right pill reports temporary mouse→LStick activation state.
	//
	// Screen readers: only the small visually-hidden status line below is a live
	// region (it survives collapse/expand); the dock itself is a plain group.
	import { comboLabel } from '../../core/combos';
	import { m, t } from '../../core/i18n';
	import { hudHintMode, hudStatusKey } from './hud-status';
	import type { Combo } from '../../core/types';
	import type { Locale } from '../../core/i18n';

	interface Props {
		iconUrl: string;
		locale: Locale;
		showHud: boolean;
		layoutMap?: ReadonlyMap<string, string>;
		toggleCombo: Combo;
		helpCombo: Combo;
		enabled: boolean;
		nativeSuppressed: boolean;
		inGame: boolean;
		/** False when one or more controller actions have no input bound. */
		bindsComplete: boolean;
		mouseLStickConfigured: boolean;
		mouseLStickActive: boolean;
		mouseLStickIconUrl: string;
		unlockCombo: Combo;
		pointerLocked?: boolean;
		lockPointerOnClick?: boolean;
	}
	let {
		iconUrl,
		locale,
		showHud,
		layoutMap,
		toggleCombo,
		helpCombo,
		enabled,
		nativeSuppressed,
		inGame,
		bindsComplete,
		mouseLStickConfigured,
		mouseLStickActive,
		mouseLStickIconUrl,
		unlockCombo,
		pointerLocked = false,
		lockPointerOnClick = true,
	}: Props = $props();

	let collapsed = $state(false);

	const STATUS_ID = 'padmonk-hud-status';
	const statusText = $derived(t(hudStatusKey(enabled, nativeSuppressed), locale));
	const hintMode = $derived(
		hudHintMode(enabled, nativeSuppressed, pointerLocked, lockPointerOnClick),
	);

	// Second line of defense (see shadow.ts CLICK-SAFETY): swallow on the dock in bubble phase
	// so internal buttons (collapse/expand) still receive events.
	const stop = (e: Event) => e.stopPropagation();
</script>

{#if showHud}
	<span id={STATUS_ID} class="sr-only" role="status">{statusText}</span>
	{#if collapsed}
		<button
			type="button"
			class="pad-hud-bg pointer-events-auto fixed bottom-3 left-3 flex cursor-pointer select-none items-center gap-1.5 rounded-sm border px-2 py-1.5 backdrop-blur-md transition-opacity duration-200 hover:opacity-100"
			class:border-pad-accent={enabled}
			class:border-pad-border={!enabled}
			class:opacity-20={inGame}
			onpointerdown={stop}
			onmousedown={stop}
			onmouseup={stop}
			onclick={(e) => {
				e.stopPropagation();
				collapsed = false;
				(e.currentTarget as HTMLElement | null)?.blur?.();
			}}
			aria-label={m.hud_expand({}, { locale })}
			aria-describedby={STATUS_ID}
			title={m.hud_expand({}, { locale })}
			data-padmonk-hud="pill"
		>
			<span
				class="pad-orb-hud grid size-5 place-items-center overflow-hidden rounded-xs"
				class:opacity-60={!enabled}
			>
				{#if iconUrl}
					<img
						src={iconUrl}
						alt=""
						aria-hidden="true"
						class="h-full w-full object-contain"
						class:grayscale={!enabled}
					/>
				{:else}
					<span class="text-pad-accent text-2xs font-bold" aria-hidden="true">p</span>
				{/if}
			</span>
			<span
				class="min-w-0 max-w-56 truncate text-2xs font-semibold tracking-widest uppercase"
				class:text-pad-accent={enabled}
				class:text-pad-muted={!enabled}
				title={nativeSuppressed ? statusText : undefined}
				aria-hidden="true"
			>
				{statusText}
			</span>
			{#if !bindsComplete}
				<span
					class="bg-pad-danger inline-block size-2 rounded-full"
					aria-label={m.hud_unmapped({}, { locale })}
				></span>
			{/if}
		</button>
	{:else}
		<!-- Defense-in-depth bubble-phase event barrier so HUD clicks never reach the game canvas. -->
		<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
		<!-- svelte-ignore a11y_click_events_have_key_events -->
		<div
			class="pad-hud-bg pointer-events-auto fixed bottom-3 left-3 flex min-w-56 pad-hud-shell select-none flex-col gap-1.5 overflow-hidden rounded-sm border p-1.5 backdrop-blur-md transition-opacity duration-200 hover:opacity-100"
			class:border-pad-accent={enabled}
			class:border-pad-border={!enabled}
			class:opacity-20={inGame}
			onpointerdown={stop}
			onmousedown={stop}
			onmouseup={stop}
			onclick={stop}
			role="group"
			aria-label="padmonk HUD"
			data-padmonk-hud="dock"
		>
			<div class="flex items-start gap-2">
				<div class="grid shrink-0 justify-items-center gap-0.5">
					<div
						class="pad-orb-hud grid size-10 place-items-center overflow-hidden rounded-sm p-1"
						class:opacity-60={!enabled}
					>
						{#if iconUrl}
							<img
								src={iconUrl}
								alt="padmonk"
								class="h-full w-full object-contain"
								class:grayscale={!enabled}
							/>
						{:else}
							<span class="text-pad-accent text-sm font-bold" aria-hidden="true">p</span>
						{/if}
					</div>
					<div
						class="text-2xs tracking-widest"
						class:text-pad-accent={enabled}
						class:text-pad-muted={!enabled}
						aria-hidden="true"
					>
						{statusText}
					</div>
				</div>

				<div class="grid min-w-0 flex-1 gap-0.5">
					<div class="flex items-center gap-1.5">
						<b class="text-pad-accent text-xs font-semibold"
							>{comboLabel(toggleCombo, locale, layoutMap)}</b
						>
						<span class="text-pad-text min-w-0 flex-1 truncate text-xs"
							>{m.hud_toggle({}, { locale })}</span
						>
					</div>
					<div class="flex items-center gap-1.5">
						<b class="text-pad-accent text-xs font-semibold"
							>{comboLabel(helpCombo, locale, layoutMap)}</b
						>
						<span class="text-pad-text min-w-0 flex-1 truncate text-xs"
							>{m.hud_binds({}, { locale })}</span
						>
					</div>
					{#if hintMode === 'paused'}
						<div class="text-pad-muted min-w-0 text-xs leading-snug">
							{m.hud_paused_hint(
								{ toggle: comboLabel(toggleCombo, locale, layoutMap) },
								{ locale },
							)}
						</div>
					{:else if hintMode === 'release'}
						<div class="flex items-center gap-1.5">
							<b class="text-pad-muted text-xs font-semibold"
								>{comboLabel(unlockCombo, locale, layoutMap)}</b
							>
							<span class="text-pad-muted min-w-0 flex-1 truncate text-xs">
								{m.hud_release_lock({}, { locale })}
							</span>
						</div>
					{:else if hintMode === 'click-lock'}
						<div class="flex items-center gap-1.5">
							<span class="text-pad-muted min-w-0 flex-1 truncate text-xs">
								{m.hud_click_lock({}, { locale })}
							</span>
						</div>
					{/if}
				</div>

				<button
					type="button"
					class="text-pad-muted hover:text-pad-accent shrink-0 cursor-pointer rounded-xs px-1 text-xs leading-none"
					aria-label={m.hud_collapse({}, { locale })}
					title={m.hud_collapse({}, { locale })}
					onclick={(e) => {
						e.stopPropagation();
						collapsed = true;
						(e.currentTarget as HTMLElement | null)?.blur?.();
					}}
				>
					<span aria-hidden="true">−</span>
				</button>
			</div>

			{#if !bindsComplete}
				<div
					class="bg-pad-danger -mx-1.5 -mb-1.5 px-2 py-1 text-center text-2xs font-semibold tracking-widest text-pad-bg uppercase"
					role="alert"
				>
					{m.hud_unmapped({}, { locale })}
				</div>
			{/if}
		</div>
	{/if}
{/if}

{#if mouseLStickConfigured && (showHud || mouseLStickActive)}
	<!-- Defense-in-depth bubble-phase event barrier so pill clicks never reach the game canvas. -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<div
		class="pointer-events-auto fixed bottom-3 right-3 flex select-none items-center gap-1.5 rounded-sm border px-2 py-1.5 backdrop-blur-md transition-colors duration-150"
		class:border-pad-accent={mouseLStickActive}
		class:bg-pad-green={mouseLStickActive}
		class:text-pad-bg={mouseLStickActive}
		class:border-pad-border={!mouseLStickActive}
		class:pad-hud-bg={!mouseLStickActive}
		class:text-pad-muted={!mouseLStickActive}
		class:opacity-20={inGame && !mouseLStickActive}
		class:opacity-90={inGame && mouseLStickActive}
		onpointerdown={stop}
		onmousedown={stop}
		onmouseup={stop}
		onclick={stop}
		role="status"
		aria-label={mouseLStickActive
			? m.hud_mouse_lstick_on({}, { locale })
			: m.hud_mouse_lstick_off({}, { locale })}
		data-padmonk-mouse-lstick={mouseLStickActive ? 'active' : 'inactive'}
	>
		{#if mouseLStickIconUrl}
			<img
				src={mouseLStickIconUrl}
				alt=""
				aria-hidden="true"
				class="size-4 object-contain"
				class:pad-icon-glow={mouseLStickActive}
			/>
		{/if}
		<span class="text-2xs font-semibold tracking-wide uppercase">
			{mouseLStickActive
				? m.hud_mouse_lstick_on({}, { locale })
				: m.hud_mouse_lstick_off({}, { locale })}
		</span>
	</div>
{/if}
