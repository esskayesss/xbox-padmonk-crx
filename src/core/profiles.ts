// Profile store public surface. Pure logic only: NO chrome.*, storage, Svelte, or DOM.
//
//   profiles-types.ts      durable shapes + mutation command union
//   profiles-normalize.ts  invariants, canonical checks, projection, resolution
//   profiles-commands.ts   immutable mutators (no-ops return the same reference)
//   seen-games.ts          seen-game registry normalization + observation merge
//   bind-validation.ts     shortcut collisions, coverage, in-profile reuse

export * from './profiles-types';
export {
	GLOBAL_KEYS,
	PROFILE_KEYS,
	createProfile,
	isCanonicalProfilesState,
	isCanonicalV1ProfilesState,
	migrateLegacyConfig,
	normalizeGlobals,
	normalizeProfileFields,
	normalizeProfilesState,
	projectProfileConfig,
	resolveProfileId,
	sameCanonicalJson,
} from './profiles-normalize';
export * from './profiles-commands';
export { mergeSeenGameObservation, normalizeSeenGames } from './seen-games';
export * from './bind-validation';
