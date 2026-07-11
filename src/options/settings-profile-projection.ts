import { normalizeConfig } from '../core/config';
import { configToProfile } from '../core/profile';
import { globalCollision, type Globals, type Profile } from '../core/profiles';
import type { Config } from '../core/types';

export function configFromDraft(globals: Globals, profile: Profile): Config {
	return normalizeConfig({
		enabled: globals.enabled,
		locale: globals.locale,
		sensitivity: profile.sensitivity,
		smoothing: profile.smoothing,
		aimMin: profile.aimMin,
		aimCurve: profile.aimCurve,
		invertY: profile.invertY,
		lockPointerOnClick: profile.lockPointerOnClick,
		toggleCombo: globals.toggleCombo,
		helpCombo: globals.helpCombo,
		bindings: profile.bindings,
	});
}

export function exportProfileDraft(globals: Globals, profile: Profile): unknown {
	return configToProfile(configFromDraft(globals, profile));
}

export function importedDraftValues(cfg: Config): {
	globals: Globals;
	profile: Pick<
		Profile,
		| 'bindings'
		| 'sensitivity'
		| 'smoothing'
		| 'aimMin'
		| 'aimCurve'
		| 'invertY'
		| 'lockPointerOnClick'
	>;
} {
	const globals: Globals = {
		enabled: cfg.enabled,
		locale: cfg.locale,
		toggleCombo: cfg.toggleCombo,
		helpCombo: cfg.helpCombo,
	};
	const bindings = { ...cfg.bindings };
	for (const inputId of Object.keys(bindings)) {
		if (globalCollision(globals, inputId)) delete bindings[inputId];
	}
	return {
		globals,
		profile: {
			bindings,
			sensitivity: cfg.sensitivity,
			smoothing: cfg.smoothing,
			aimMin: cfg.aimMin,
			aimCurve: cfg.aimCurve,
			invertY: cfg.invertY,
			lockPointerOnClick: cfg.lockPointerOnClick,
		},
	};
}
