// HUD status wording shared by the expanded dock and the collapsed pill.

export type HudStatusKey = 'hud_paused_native' | 'hud_on' | 'hud_off';

/** A native-pad pause outranks ON/OFF so both HUD shapes surface it. */
export function hudStatusKey(enabled: boolean, nativeSuppressed: boolean): HudStatusKey {
	if (nativeSuppressed) return 'hud_paused_native';
	return enabled ? 'hud_on' : 'hud_off';
}
