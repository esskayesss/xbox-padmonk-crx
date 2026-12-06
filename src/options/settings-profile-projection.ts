import { normalizeConfig } from '../core/config';
import { configToProfile } from '../core/profile';
import { globalCollision, profileInputSet, type Globals, type Profile } from '../core/profiles';
import type { Config } from '../core/types';

export function configFromDraft(globals: Globals, profile: Profile): Config {
	return normalizeConfig({
		enabled: globals.enabled,
		showHud: globals.showHud ?? true,
		locale: globals.locale,
		sensitivity: profile.sensitivity,
		verticalScale: profile.verticalScale,
		smoothing: profile.smoothing,
		aimMin: profile.aimMin,
		aimCurve: profile.aimCurve,
		invertY: profile.invertY,
		lockPointerOnClick: profile.lockPointerOnClick,
		rawMouseInput: profile.rawMouseInput,
		mouseLStickInput: profile.mouseLStickInput,
		mouseLStickMode: profile.mouseLStickMode,
		toggleCombo: globals.toggleCombo,
		helpCombo: globals.helpCombo,
		...(globals.unlockCombo ? { unlockCombo: globals.unlockCombo } : {}),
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
		| 'verticalScale'
		| 'smoothing'
		| 'aimMin'
		| 'aimCurve'
		| 'invertY'
		| 'lockPointerOnClick'
		| 'rawMouseInput'
		| 'mouseLStickInput'
		| 'mouseLStickMode'
	>;
} {
	const globals: Globals = {
		enabled: cfg.enabled,
		...(cfg.showHud ? {} : { showHud: false }),
		locale: cfg.locale,
		toggleCombo: cfg.toggleCombo,
		helpCombo: cfg.helpCombo,
		...(cfg.unlockCombo ? { unlockCombo: cfg.unlockCombo } : {}),
	};
	const bindings = { ...cfg.bindings };
	const profileInputs = profileInputSet(bindings, cfg.mouseLStickInput);
	for (const inputId of Object.keys(bindings)) {
		if (globalCollision(globals, inputId, profileInputs)) delete bindings[inputId];
	}
	// Match controller-binding sanitation: strip activation when it collides with
	// imported global toggle/help (reachability rule).
	const mouseLStickInput =
		cfg.mouseLStickInput &&
		(globalCollision(globals, cfg.mouseLStickInput, profileInputs) ||
			bindings[cfg.mouseLStickInput])
			? null
			: cfg.mouseLStickInput;
	return {
		globals,
		profile: {
			bindings,
			sensitivity: cfg.sensitivity,
			verticalScale: cfg.verticalScale,
			smoothing: cfg.smoothing,
			aimMin: cfg.aimMin,
			aimCurve: cfg.aimCurve,
			invertY: cfg.invertY,
			lockPointerOnClick: cfg.lockPointerOnClick,
			rawMouseInput: cfg.rawMouseInput,
			mouseLStickInput,
			mouseLStickMode: cfg.mouseLStickMode,
		},
	};
}
