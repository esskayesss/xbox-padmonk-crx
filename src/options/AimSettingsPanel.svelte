<script lang="ts">
	import { AIM_CONTROLS, aimDisplayFill, aimDisplayValue } from '../core/aim-settings';
	import { isBareEscapeCombo, resolveUnlockCombo } from '../core/fields';
	import { m, t as translate } from '../core/i18n';
	import { prettyInput } from '../core/labels';
	import { supportsRightControlUnlock } from '../shared/keyboard-layout';
	import type { AimSettingKey } from '../core/aim-settings';
	import type { Locale } from '../core/i18n';
	import type { Profile } from '../core/profiles';
	import type { Config } from '../core/types';

	const OPT_AIM_COPY = {
		sensitivity: { label: 'opt_aim_sensitivity_label', desc: 'opt_aim_sensitivity_desc' },
		verticalScale: {
			label: 'opt_aim_vertical_scale_label',
			desc: 'opt_aim_vertical_scale_desc',
		},
		smoothing: { label: 'opt_aim_smoothing_label', desc: 'opt_aim_smoothing_desc' },
		aimMin: { label: 'opt_aim_deadzone_label', desc: 'opt_aim_deadzone_desc' },
		aimCurve: { label: 'opt_aim_curve_label', desc: 'opt_aim_curve_desc' },
	} satisfies Record<AimSettingKey, { label: string; desc: string }>;

	interface Props {
		config: Config;
		profile: Profile;
		locale: Locale;
		layoutMap?: ReadonlyMap<string, string>;
		disabled: boolean;
		capturingActivation: boolean;
		onNumberChange: (key: AimSettingKey, raw: string) => void;
		onBooleanChange: (
			key: 'invertY' | 'lockPointerOnClick' | 'rawMouseInput',
			value: boolean,
		) => void;
		onToggleActivationCapture: () => void;
		onUnbindActivation: () => void;
		onModeChange: (mode: 'hold' | 'toggle') => void;
	}

	let {
		config,
		profile,
		locale,
		layoutMap,
		disabled,
		capturingActivation,
		onNumberChange,
		onBooleanChange,
		onToggleActivationCapture,
		onUnbindActivation,
		onModeChange,
	}: Props = $props();

	const platformHasRightCtrl = supportsRightControlUnlock();
	const effectiveUnlock = $derived(
		resolveUnlockCombo(
			config.unlockCombo,
			platformHasRightCtrl &&
				!config.bindings.ControlRight &&
				config.mouseLStickInput !== 'ControlRight',
		),
	);

	/**
	 * Commit a typed number, then write the clamped display value back to the
	 * element: when clamping lands on the already-committed value, no reactive
	 * update fires and the input would otherwise keep showing the stale text.
	 */
	function commitNumber(input: HTMLInputElement, setting: (typeof AIM_CONTROLS)[number]): void {
		onNumberChange(setting.key, input.value);
		input.value = aimDisplayValue(config, setting.key).toFixed(setting.dp);
	}
</script>

<h3
	class="text-pad-muted border-pad-chip mt-7 mb-2.5 border-b pb-1.5 text-sm font-normal tracking-widest uppercase"
>
	{m.opt_behavior_section({}, { locale })}
</h3>
<p class="text-pad-muted mb-4 max-w-3xl text-sm leading-6">
	{m.opt_behavior_intro({}, { locale })}
</p>
<div class="grid grid-cols-1 items-center gap-x-6 gap-y-3 md:grid-cols-aim-field">
	{#each AIM_CONTROLS as setting (setting.key)}
		<div>
			<label
				id={`settings-${setting.key}-label`}
				for={`settings-${setting.key}-range`}
				class="text-pad-text/85 block font-semibold"
			>
				{translate(OPT_AIM_COPY[setting.key].label, locale)}
			</label>
			<p class="text-pad-muted mt-1 text-xs leading-snug">
				{translate(OPT_AIM_COPY[setting.key].desc, locale)}
			</p>
		</div>
		<div class="flex items-center gap-3">
			<input
				id={`settings-${setting.key}-range`}
				type="range"
				class="pad-range w-full"
				aria-labelledby={`settings-${setting.key}-label`}
				style={`--pad-fill: ${aimDisplayFill(config, setting.key)}%`}
				min={setting.min}
				max={setting.max}
				step={setting.step}
				value={aimDisplayValue(config, setting.key)}
				{disabled}
				oninput={(event) => onNumberChange(setting.key, event.currentTarget.value)}
			/>
			<input
				type="number"
				class="pad-number w-20 shrink-0 rounded-sm px-2 py-1 text-right font-mono text-sm"
				aria-label={m.aim_value_aria(
					{ label: translate(OPT_AIM_COPY[setting.key].label, locale) },
					{ locale },
				)}
				min={setting.min}
				max={setting.max}
				step={setting.step}
				value={aimDisplayValue(config, setting.key).toFixed(setting.dp)}
				{disabled}
				onchange={(event) => commitNumber(event.currentTarget, setting)}
			/>
		</div>
	{/each}

	<div>
		<label
			id="settings-invertY-label"
			for="settings-invertY"
			class="text-pad-text/85 block font-semibold">{m.opt_invert_label({}, { locale })}</label
		>
		<p class="text-pad-muted mt-1 text-xs leading-snug">
			{m.opt_behavior_invert_desc({}, { locale })}
		</p>
	</div>
	<div>
		<input
			id="settings-invertY"
			type="checkbox"
			class="accent-pad-accent"
			checked={profile.invertY}
			{disabled}
			onchange={(event) => onBooleanChange('invertY', event.currentTarget.checked)}
		/>
	</div>

	<div>
		<label
			id="settings-lockPointer-label"
			for="settings-lockPointer"
			class="text-pad-text/85 block font-semibold">{m.opt_lock_label({}, { locale })}</label
		>
		<p class="text-pad-muted mt-1 text-xs leading-snug">
			{isBareEscapeCombo(effectiveUnlock)
				? m.opt_behavior_lock_desc({}, { locale })
				: m.opt_behavior_lock_desc_no_esc({}, { locale })}
		</p>
	</div>
	<div>
		<input
			id="settings-lockPointer"
			type="checkbox"
			class="accent-pad-accent"
			checked={profile.lockPointerOnClick}
			{disabled}
			onchange={(event) => onBooleanChange('lockPointerOnClick', event.currentTarget.checked)}
		/>
	</div>

	<div>
		<label
			id="settings-rawMouseInput-label"
			for="settings-rawMouseInput"
			class="text-pad-text/85 block font-semibold">{m.opt_raw_mouse_label({}, { locale })}</label
		>
		<p class="text-pad-muted mt-1 text-xs leading-snug">
			{m.opt_behavior_raw_mouse_desc({}, { locale })}
		</p>
	</div>
	<div>
		<input
			id="settings-rawMouseInput"
			type="checkbox"
			class="accent-pad-accent"
			checked={profile.rawMouseInput}
			{disabled}
			onchange={(event) => onBooleanChange('rawMouseInput', event.currentTarget.checked)}
		/>
	</div>

	<div>
		<div id="settings-mouseLStick-label" class="text-pad-text/85 block font-semibold">
			{m.opt_mouse_lstick_label({}, { locale })}
		</div>
		<p class="text-pad-muted mt-1 text-xs leading-snug">
			{m.opt_mouse_lstick_desc({}, { locale })}
		</p>
	</div>
	<div
		class="flex flex-wrap items-center gap-1.5"
		role="group"
		aria-labelledby="settings-mouseLStick-label"
	>
		{#if profile.mouseLStickInput}
			<span
				class="bg-pad-chip border-pad-border inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-sm"
			>
				<b class="text-pad-key font-semibold"
					>{prettyInput(profile.mouseLStickInput, locale, layoutMap)}</b
				>
				<button
					type="button"
					class="chip-x text-pad-danger cursor-pointer font-bold"
					title={m.opt_unbind({}, { locale })}
					aria-label={m.opt_unbind_aria(
						{ input: prettyInput(profile.mouseLStickInput, locale, layoutMap) },
						{ locale },
					)}
					{disabled}
					onclick={onUnbindActivation}>×</button
				>
			</span>
		{/if}
		<button
			type="button"
			class="cursor-pointer rounded-md border border-dashed px-2.5 py-0.5 text-sm {capturingActivation
				? 'border-pad-capture bg-pad-capture-bg text-pad-capture animate-pulse'
				: 'border-pad-accent/40 bg-pad-green/10 text-pad-accent'}"
			{disabled}
			onclick={onToggleActivationCapture}
		>
			{capturingActivation ? m.opt_capture_input({}, { locale }) : m.opt_add({}, { locale })}
		</button>
	</div>

	<div>
		<label
			id="settings-mouseLStickMode-label"
			for="settings-mouseLStickMode"
			class="text-pad-text/85 block font-semibold"
			>{m.opt_mouse_lstick_mode_label({}, { locale })}</label
		>
		<p class="text-pad-muted mt-1 text-xs leading-snug">
			{m.opt_mouse_lstick_mode_desc({}, { locale })}
		</p>
	</div>
	<div>
		<select
			id="settings-mouseLStickMode"
			class="pad-number rounded-sm px-2 py-1 text-sm"
			aria-labelledby="settings-mouseLStickMode-label"
			value={profile.mouseLStickMode}
			{disabled}
			onchange={(event) => onModeChange(event.currentTarget.value === 'toggle' ? 'toggle' : 'hold')}
		>
			<option value="hold">{m.opt_mouse_lstick_mode_hold({}, { locale })}</option>
			<option value="toggle">{m.opt_mouse_lstick_mode_toggle({}, { locale })}</option>
		</select>
	</div>
</div>
