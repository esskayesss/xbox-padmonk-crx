<script lang="ts">
	import { AIM_CONTROLS, aimDisplayFill, aimDisplayValue } from '../core/aim-settings';
	import { m, t as translate } from '../core/i18n';
	import type { AimSettingKey } from '../core/aim-settings';
	import type { Locale } from '../core/i18n';
	import type { Profile } from '../core/profiles';
	import type { Config } from '../core/types';

	const OPT_AIM_COPY = {
		sensitivity: { label: 'opt_aim_sensitivity_label', desc: 'opt_aim_sensitivity_desc' },
		smoothing: { label: 'opt_aim_smoothing_label', desc: 'opt_aim_smoothing_desc' },
		aimMin: { label: 'opt_aim_deadzone_label', desc: 'opt_aim_deadzone_desc' },
		aimCurve: { label: 'opt_aim_curve_label', desc: 'opt_aim_curve_desc' },
	} satisfies Record<AimSettingKey, { label: string; desc: string }>;

	interface Props {
		config: Config;
		profile: Profile;
		locale: Locale;
		disabled: boolean;
		onNumberChange: (key: AimSettingKey, raw: string) => void;
		onBooleanChange: (key: 'invertY' | 'lockPointerOnClick', value: boolean) => void;
	}

	let { config, profile, locale, disabled, onNumberChange, onBooleanChange }: Props = $props();
</script>

<h3
	class="text-pad-muted border-pad-chip mt-7 mb-2.5 border-b pb-1.5 text-sm font-normal tracking-widest uppercase"
>
	{m.opt_behavior_section({}, { locale })}
</h3>
<p class="text-pad-muted mb-4 max-w-3xl text-sm leading-6">
	{m.opt_behavior_intro({}, { locale })}
</p>
<div class="grid grid-cols-aim-field items-center gap-x-6 gap-y-3">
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
				onchange={(event) => onNumberChange(setting.key, event.currentTarget.value)}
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
			{m.opt_behavior_lock_desc({}, { locale })}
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
</div>
