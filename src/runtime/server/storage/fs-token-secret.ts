const MIN_SECRET_LENGTH = 32;
const MIN_DISTINCT_CHARACTERS = 8;
/** Values from the documentation. Anyone can read them. */
const PLACEHOLDER = /^replace-with-/i;

const INVALID_TOKEN_SECRET =
    'OR3_STORAGE_FS_TOKEN_SECRET must be a random value of at least 32 characters. Generate one with openssl rand -hex 32 and restart all instances.';

/**
 * Refuse keys that can be guessed offline from one signed URL. No check can
 * prove randomness, so this accepts any encoding instead of rejecting strong
 * keys that existing installations already use.
 */
export function parseFsTokenSecret(value: string): string {
    if (
        value.length < MIN_SECRET_LENGTH ||
        new Set(value).size < MIN_DISTINCT_CHARACTERS ||
        PLACEHOLDER.test(value)
    ) {
        throw new Error(INVALID_TOKEN_SECRET);
    }
    return value;
}
