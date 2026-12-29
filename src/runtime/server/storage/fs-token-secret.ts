const TOKEN_SECRET_BYTES = 32;
const MIN_DISTINCT_SECRET_BYTES = 16;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const INVALID_TOKEN_SECRET =
    'OR3_STORAGE_FS_TOKEN_SECRET must be encode at least 32 random bytes in hex or unpadded base64url. Generate a new value with openssl rand -hex 32 and restart all instances.';

// Validate the encoded material, but keep the original HMAC key spelling.
export function parseFsTokenSecret(value: string): string {
    const hex = /^[a-f0-9]+$/i.test(value);
    // The managed Cloud installer prefixes its 43-character key with or3-.
    const material = value.length === 47 && value.startsWith('or3-') ? value.slice(4) : value;
    const encoding = hex ? 'hex' : 'base64url';
    const decoded = Buffer.from(material, encoding);
    if (
        !BASE64URL.test(material) ||
        decoded.length < TOKEN_SECRET_BYTES ||
        decoded.toString(encoding) !== (hex ? material.toLowerCase() : material) ||
        new Set(decoded).size < MIN_DISTINCT_SECRET_BYTES
    ) {
        throw new Error(INVALID_TOKEN_SECRET);
    }

    return value;
}
