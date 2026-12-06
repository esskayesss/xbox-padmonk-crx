import { SCHEMA_VERSION, type ProfilesMutationCommand, type ProfilesState } from '../core/profiles';

export const PROFILES_READ = 'profiles-read';
export const PROFILES_MUTATION = 'profiles-mutation';
export const PROFILES_IMPORT = 'profiles-import';

/**
 * Mutations and imports return the committed authority snapshot, so clients
 * never need a follow-up read. `changed` is false for no-op commands (revision
 * unchanged).
 */
export type ProfilesMutationResponse =
	| { ok: true; state: ProfilesState; changed: boolean }
	| { ok: false; error: string };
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

/**
 * Envelope check for a worker-owned snapshot. The worker is the trusted single
 * writer and only ever replies with normalized state, so clients verify shape,
 * not canonical form.
 */
function isStateEnvelope(value: unknown): value is ProfilesState {
	return (
		isRecord(value) &&
		value.version === SCHEMA_VERSION &&
		typeof value.revision === 'number' &&
		Array.isArray(value.profiles) &&
		value.profiles.length > 0 &&
		typeof value.globalDefaultProfileId === 'string' &&
		isRecord(value.gameDefaults) &&
		isRecord(value.seenGames) &&
		isRecord(value.globals)
	);
}

function isFailure(value: Record<string, unknown>): boolean {
	return value.ok === false && typeof value.error === 'string' && Object.keys(value).length === 2;
}

export function isProfilesMutationResponse(value: unknown): value is ProfilesMutationResponse {
	return (
		isRecord(value) &&
		((value.ok === true &&
			Object.keys(value).length === 3 &&
			typeof value.changed === 'boolean' &&
			isStateEnvelope(value.state)) ||
			isFailure(value))
	);
}

export function isProfilesReadResponse(value: unknown): value is ProfilesReadResponse {
	return (
		isRecord(value) &&
		((value.ok === true && Object.keys(value).length === 2 && isStateEnvelope(value.state)) ||
			isFailure(value))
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
