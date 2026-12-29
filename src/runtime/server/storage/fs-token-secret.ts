const TOKEN_SECRET_BYTES = 32;
const TOKEN_SECRET_BASE64URL_LENGTH = 43;
const MIN_DISTINCT_SECRET_BYTES = 16;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const INVALID_TOKEN_SECRET =
    'OR3_STORAGE_FS_TOKEN_SECRET must be a canonical base64url encoding of 32 cryptographically random bytes.';

/**
 * Validate the external representation before it is used as an HMAC key.
 * Canonical encoding prevents alternate textual forms, while the diversity
 * floor rejects trivially predictable repeated-byte material.
 */
export function parseFsTokenSecret(value: string): string {
    if (value.length !== TOKEN_SECRET_BASE64URL_LENGTH || !BASE64URL.test(value)) {
        throw new Error(INVALID_TOKEN_SECRET);
    }

    const decoded = Buffer.from(value, 'base64url');
    if (
        decoded.length !== TOKEN_SECRET_BYTES ||
        decoded.toString('base64url') !== value ||
        new Set(decoded).size < MIN_DISTINCT_SECRET_BYTES
    ) {
        throw new Error(INVALID_TOKEN_SECRET);
    }

    return value;
}
