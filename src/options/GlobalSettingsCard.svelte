<script lang="ts">
	import { comboLabel } from '../core/combos';
	import { resolveUnlockCombo } from '../core/fields';
	import { locales, localeName, m } from '../core/i18n';
	import type { Locale } from '../core/i18n';
	import type { Globals } from '../core/profiles';
	import { supportsRightControlUnlock } from '../shared/keyboard-layout';

	type ComboCapture = 'toggle' | 'help' | 'unlock' | null;

	interface Props {
		globals: Globals;
		locale: Locale;
		layoutMap?: ReadonlyMap<string, string>;
		dirty: boolean;
		error: string | null;
		/** Blocks draft fields/capture. */
		disabled: boolean;
		/** Blocks save authority action while retaining editable draft fields. */
		saveDisabled?: boolean;
		capturing: ComboCapture;
		onEnabledChange: (value: boolean) => void;
		onShowHudChange: (value: boolean) => void;
		onLocaleChange: (value: Locale) => void;
		onToggleCapture: (kind: Exclude<ComboCapture, null>) => void;
		onResetUnlock: () => void;
		onSave: () => void | Promise<void>;
	}

	let {
		globals,
		locale,
		layoutMap,
		dirty,
		error,
		disabled,
		saveDisabled = false,
		capturing,
		onEnabledChange,
		onShowHudChange,
		onLocaleChange,
		onToggleCapture,
		onResetUnlock,
		onSave,
	}: Props = $props();

	const platformHasRightCtrl = supportsRightControlUnlock();
	const toggleLabel = $derived(comboLabel(globals.toggleCombo, locale, layoutMap));
	const helpLabel = $derived(comboLabel(globals.helpCombo, locale, layoutMap));
	const effectiveUnlockCombo = $derived(
		resolveUnlockCombo(globals.unlockCombo, platformHasRightCtrl),
	);
	const unlockLabel = $derived(comboLabel(effectiveUnlockCombo, locale, layoutMap));

	function captureLabel(kind: Exclude<ComboCapture, null>, label: string): string {
		return capturing === kind ? m.opt_capture_combo({}, { locale }) : label;
	}
</script>

<section class="pad-panel-bg border-pad-border mb-6 rounded-md border p-4">
	<div class="mb-3 flex items-center justify-between gap-3">
		<h2 class="text-pad-muted text-sm font-normal tracking-widest uppercase">
			{m.opt_global_section({}, { locale })}
		</h2>
		<div class="flex items-center gap-2">
			{#if dirty}
				<span class="text-pad-capture text-2xs tracking-wide uppercase"
					>{m.opt_unsaved({}, { locale })}</span
				>
			{/if}
			<button
				type="button"
				class="bg-pad-green text-pad-white cursor-pointer rounded-md px-3.5 py-1.5 text-sm font-semibold hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
				disabled={saveDisabled || !dirty}
				onclick={onSave}
			>
				{m.opt_save_global({}, { locale })}
			</button>
		</div>
	</div>

	{#if error}
		<div
			role="alert"
			class="border-pad-danger-border text-pad-danger mb-3 rounded-md border bg-transparent px-3 py-2 text-sm"
		>
			⚠ {error}
		</div>
	{/if}

	<div class="grid grid-cols-1 items-center gap-x-6 gap-y-3 md:grid-cols-aim-field">
		<div>
			<label for="settings-enabled" class="text-pad-text/85 block font-semibold"
				>{m.opt_master_enable({}, { locale })}</label
			>
		</div>
		<div>
			<input
				id="settings-enabled"
				type="checkbox"
				class="accent-pad-accent"
				checked={globals.enabled}
				{disabled}
				onchange={(event) => onEnabledChange(event.currentTarget.checked)}
			/>
		</div>

		<div>
			<label for="settings-showHud" class="text-pad-text/85 block font-semibold"
				>{m.opt_show_hud_label({}, { locale })}</label
			>
			<p class="text-pad-muted mt-1 text-xs leading-snug">
				{m.opt_show_hud_desc({}, { locale })}
			</p>
		</div>
		<div>
			<input
				id="settings-showHud"
				type="checkbox"
				class="accent-pad-accent"
				checked={globals.showHud ?? true}
				{disabled}
				onchange={(event) => onShowHudChange(event.currentTarget.checked)}
			/>
		</div>

		<div>
			<label
				id="settings-language-label"
				for="settings-language"
				class="text-pad-text/85 block font-semibold">{m.opt_language_label({}, { locale })}</label
			>
		</div>
		<div>
			<select
				id="settings-language"
				aria-labelledby="settings-language-label"
				class="pad-number rounded-sm px-2 py-1 text-sm"
				value={globals.locale}
				{disabled}
				onchange={(event) => onLocaleChange(event.currentTarget.value as Locale)}
			>
				{#each locales as code (code)}
					<option value={code}>{localeName(code)}</option>
				{/each}
			</select>
		</div>

		<div>
			<div class="text-pad-text/85 font-semibold">{m.opt_toggle_label({}, { locale })}</div>
			<p class="text-pad-muted mt-1 text-xs leading-snug">
				{m.opt_behavior_toggle_desc({}, { locale })}
			</p>
		</div>
		<div>
			<button
				type="button"
				class="cursor-pointer rounded-md border border-dashed px-2.5 py-0.5 text-sm {capturing ===
				'toggle'
					? 'border-pad-capture bg-pad-capture-bg text-pad-capture animate-pulse'
					: 'border-pad-accent/40 bg-pad-green/10 text-pad-accent'}"
				{disabled}
				onclick={() => onToggleCapture('toggle')}
			>
				{captureLabel('toggle', toggleLabel)}
			</button>
		</div>

		<div>
			<div class="text-pad-text/85 font-semibold">{m.opt_help_label({}, { locale })}</div>
			<p class="text-pad-muted mt-1 text-xs leading-snug">
				{m.opt_behavior_help_desc({}, { locale })}
			</p>
		</div>
		<div>
			<button
				type="button"
				class="cursor-pointer rounded-md border border-dashed px-2.5 py-0.5 text-sm {capturing ===
				'help'
					? 'border-pad-capture bg-pad-capture-bg text-pad-capture animate-pulse'
					: 'border-pad-accent/40 bg-pad-green/10 text-pad-accent'}"
				{disabled}
				onclick={() => onToggleCapture('help')}
			>
				{captureLabel('help', helpLabel)}
			</button>
		</div>

		<div>
			<div class="text-pad-text/85 font-semibold">{m.opt_unlock_label({}, { locale })}</div>
			<p class="text-pad-muted mt-1 text-xs leading-snug">
				{m.opt_behavior_unlock_desc({}, { locale })}
			</p>
		</div>
		<div class="flex flex-wrap items-center gap-2">
			<button
				type="button"
				class="cursor-pointer rounded-md border border-dashed px-2.5 py-0.5 text-sm {capturing ===
				'unlock'
					? 'border-pad-capture bg-pad-capture-bg text-pad-capture animate-pulse'
					: 'border-pad-accent/40 bg-pad-green/10 text-pad-accent'}"
				{disabled}
				onclick={() => onToggleCapture('unlock')}
			>
				{captureLabel('unlock', unlockLabel)}
			</button>
			{#if globals.unlockCombo !== undefined}
				<button
					type="button"
					class="border-pad-border text-pad-muted hover:text-pad-accent cursor-pointer rounded-md border px-2 py-0.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
					{disabled}
					onclick={onResetUnlock}
				>
					{m.popup_reset({}, { locale })}
				</button>
			{/if}
		</div>
	</div>
</section>
