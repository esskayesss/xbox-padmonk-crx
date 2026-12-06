// HUD status wording shared by the expanded dock and the collapsed pill.

export type HudStatusKey = 'hud_paused_native' | 'hud_on' | 'hud_off';

export type HudHintMode = 'paused' | 'release' | 'click-lock';

/** A native-pad pause outranks ON/OFF so both HUD shapes surface it. */
export function hudStatusKey(enabled: boolean, nativeSuppressed: boolean): HudStatusKey {
	if (nativeSuppressed) return 'hud_paused_native';
	return enabled ? 'hud_on' : 'hud_off';
}

/** Determine which secondary hint line to show below the toggle/binds combos. */
export function hudHintMode(enabled: boolean, nativeSuppressed: boolean): HudHintMode {
	if (nativeSuppressed) return 'paused';
	return enabled ? 'release' : 'click-lock';
}
