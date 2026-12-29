import { randomBytes, randomUUID } from 'node:crypto';
import { describe, it, expect, afterEach } from 'vitest';
import { resolveFsUrlTtlSeconds, validateFsStorageConfig } from '../server/storage/fs-config';

const TEST_SECRET = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const INVALID_SECRET_MESSAGE =
    'OR3_STORAGE_FS_TOKEN_SECRET must encode at least 32 random bytes in hex or unpadded base64url. Generate a new value with openssl rand -hex 32 and restart all instances.';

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

    it('accepts wizard, managed Cloud, OpenSSL and provider-generated keys', () => {
        process.env.OR3_STORAGE_FS_ROOT = '/tmp/or3-storage';
        for (let sample = 0; sample < 32; sample++) {
            const bytes = randomBytes(32);
            for (const secret of [
                randomBytes(36).toString('base64url'),
                'or3-build-only-storage-token-not-for-runtime',
                `dev-storage-${randomBytes(24).toString('hex')}`,
                randomUUID() + randomUUID(),
                `or3-${bytes.toString('base64url')}`,
                bytes.toString('hex'), bytes.toString('hex').toUpperCase(),
                bytes.toString('base64url'), randomBytes(48).toString('base64url'),
            ]) {
                process.env.OR3_STORAGE_FS_TOKEN_SECRET = secret;
                expect(validateFsStorageConfig(makeRuntimeConfig()).isValid).toBe(true);
            }
        }
    });

    it.each([
        ['CI placeholder', 'ci-only-storage-secret-0123456789abcdef0123456789abcdef'],
        ['single UUID', randomUUID()],
        ['isolation fixture', 'disposable-fixture-signing-key-0123456789'],
        ['provider docs', 'replace-with-32+-char-random-secret'],
        ['environment docs', 'replace-with-a-long-random-secret'],
        ['provider list', 'replace-with-random-secret'],
        ['short hex', randomBytes(24).toString('hex')],
        ['repeated hex', 'ab'.repeat(32)],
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
