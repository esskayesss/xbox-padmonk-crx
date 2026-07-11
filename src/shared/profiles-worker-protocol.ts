import {
	isCanonicalProfilesState,
	type ProfilesMutationCommand,
	type ProfilesState,
} from '../core/profiles';

export const PROFILES_READ = 'profiles-read';
export const PROFILES_MUTATION = 'profiles-mutation';
export const PROFILES_IMPORT = 'profiles-import';

export type ProfilesMutationResponse = { ok: true } | { ok: false; error: string };
export type ProfilesReadResponse =
	| { ok: true; state: ProfilesState }
	| { ok: false; error: string };

export type ProfilesWorkerRequest =
	| { __padmonk: typeof PROFILES_READ }
	| { __padmonk: typeof PROFILES_MUTATION; command: unknown }
	| { __padmonk: typeof PROFILES_IMPORT; state: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isProfilesMutationResponse(value: unknown): value is ProfilesMutationResponse {
	return (
		isRecord(value) &&
		((value.ok === true && Object.keys(value).length === 1) ||
			(value.ok === false && typeof value.error === 'string' && Object.keys(value).length === 2))
	);
}

export function isProfilesReadResponse(value: unknown): value is ProfilesReadResponse {
	return (
		isRecord(value) &&
		((value.ok === true &&
			Object.keys(value).length === 2 &&
			isCanonicalProfilesState(value.state)) ||
			(value.ok === false && typeof value.error === 'string' && Object.keys(value).length === 2))
	);
}

export function parseProfilesWorkerRequest(value: unknown): ProfilesWorkerRequest | null {
	if (!isRecord(value) || typeof value.__padmonk !== 'string') return null;
	switch (value.__padmonk) {
		case PROFILES_READ:
			return Object.keys(value).length === 1 ? { __padmonk: PROFILES_READ } : null;
		case PROFILES_MUTATION:
			return Object.keys(value).length === 2 && 'command' in value
				? { __padmonk: PROFILES_MUTATION, command: value.command }
				: null;
		case PROFILES_IMPORT:
			return Object.keys(value).length === 2 && 'state' in value
				? { __padmonk: PROFILES_IMPORT, state: value.state }
				: null;
		default:
			return null;
	}
}

export function profilesReadRequest(): ProfilesWorkerRequest {
	return { __padmonk: PROFILES_READ };
}

export function profilesMutationRequest(command: ProfilesMutationCommand): ProfilesWorkerRequest {
	return { __padmonk: PROFILES_MUTATION, command };
}

export function profilesImportRequest(state: ProfilesState): ProfilesWorkerRequest {
	return { __padmonk: PROFILES_IMPORT, state };
}
