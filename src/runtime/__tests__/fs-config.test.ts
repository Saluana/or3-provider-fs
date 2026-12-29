import { describe, it, expect, afterEach } from 'vitest';
import { resolveFsUrlTtlSeconds, validateFsStorageConfig } from '../server/storage/fs-config';

const TEST_SECRET = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const INVALID_SECRET_MESSAGE =
    'OR3_STORAGE_FS_TOKEN_SECRET must be a canonical base64url encoding of 32 cryptographically random bytes.';

function makeRuntimeConfig(overrides: Record<string, unknown> = {}): ReturnType<typeof useRuntimeConfig> {
    return {
        auth: { enabled: true, strict: false },
        storage: { enabled: true, provider: 'fs' },
        public: { auth: { enabled: true }, storage: { enabled: true, provider: 'fs' } },
        ...overrides,
    } as ReturnType<typeof useRuntimeConfig>;
}

describe('fs-config', () => {
    afterEach(() => {
        delete process.env.OR3_STORAGE_FS_URL_TTL_SECONDS;
        delete process.env.OR3_STORAGE_FS_ROOT;
        delete process.env.OR3_STORAGE_FS_TOKEN_SECRET;
    });

    it('rejects invalid TTL env values', () => {
        process.env.OR3_STORAGE_FS_URL_TTL_SECONDS = 'not-a-number';
        expect(() => resolveFsUrlTtlSeconds()).toThrow(
            'OR3_STORAGE_FS_URL_TTL_SECONDS must be an integer between 1 and 3600.',
        );
    });

    it('rejects out-of-range TTL env values', () => {
        process.env.OR3_STORAGE_FS_URL_TTL_SECONDS = '0';
        expect(() => resolveFsUrlTtlSeconds()).toThrow('OR3_STORAGE_FS_URL_TTL_SECONDS must be between 1 and 3600.');
    });

    it('accepts valid TTL from env', () => {
        process.env.OR3_STORAGE_FS_URL_TTL_SECONDS = '120';
        expect(resolveFsUrlTtlSeconds()).toBe(120);
    });

    it('rejects URL lifetimes longer than one hour', () => {
        process.env.OR3_STORAGE_FS_URL_TTL_SECONDS = '3601';
        expect(() => resolveFsUrlTtlSeconds()).toThrow(
            'OR3_STORAGE_FS_URL_TTL_SECONDS must be between 1 and 3600.'
        );
    });

    it('validates required env vars', () => {
        const diagnostics = validateFsStorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(false);
        expect(diagnostics.errors).toContain('Missing OR3_STORAGE_FS_ROOT.');
        expect(diagnostics.errors).toContain('Missing OR3_STORAGE_FS_TOKEN_SECRET.');
    });

    it('accepts valid absolute root and token secret', () => {
        process.env.OR3_STORAGE_FS_ROOT = '/tmp/or3-storage';
        process.env.OR3_STORAGE_FS_TOKEN_SECRET = TEST_SECRET;
        const diagnostics = validateFsStorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(true);
    });

    it.each([
        ['short secret', 'dictionary-word'],
        ['low-diversity key', Buffer.alloc(32).toString('base64url')],
        ['non-canonical encoding', `${TEST_SECRET}=`],
    ])('rejects %s during startup diagnostics', (_case, secret) => {
        process.env.OR3_STORAGE_FS_ROOT = '/tmp/or3-storage';
        process.env.OR3_STORAGE_FS_TOKEN_SECRET = secret;

        const diagnostics = validateFsStorageConfig(makeRuntimeConfig());

        expect(diagnostics.isValid).toBe(false);
        expect(diagnostics.errors).toContain(INVALID_SECRET_MESSAGE);
    });

    it('marks TTL config invalid during startup diagnostics', () => {
        process.env.OR3_STORAGE_FS_ROOT = '/tmp/or3-storage';
        process.env.OR3_STORAGE_FS_TOKEN_SECRET = TEST_SECRET;
        process.env.OR3_STORAGE_FS_URL_TTL_SECONDS = '-5';

        const diagnostics = validateFsStorageConfig(makeRuntimeConfig());
        expect(diagnostics.isValid).toBe(false);
        expect(diagnostics.errors).toContain('OR3_STORAGE_FS_URL_TTL_SECONDS must be between 1 and 3600.');
    });
});
