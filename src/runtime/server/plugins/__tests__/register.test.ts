import { beforeEach, describe, expect, it, vi } from 'vitest';

const registerStorageGatewayAdapterMock = vi.hoisted(() => vi.fn());
const TEST_SECRET = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const INVALID_SECRET_MESSAGE =
    'OR3_STORAGE_FS_TOKEN_SECRET must be encode at least 32 random bytes in hex or unpadded base64url. Generate a new value with openssl rand -hex 32 and restart all instances.';

vi.mock('nitropack/runtime/plugin', () => ({
    defineNitroPlugin: (plugin: () => unknown) => plugin(),
}));

vi.mock('~~/server/storage/gateway/registry', () => ({
    registerStorageGatewayAdapter: registerStorageGatewayAdapterMock as unknown,
}));

// Registration validates configuration without resolving request sessions.
// Keep host auth initialization outside this provider-boot contract suite.
vi.mock('~~/server/auth/can', () => ({ requireCan: vi.fn() }));
vi.mock('~~/server/auth/session', () => ({ resolveSessionContext: vi.fn() }));

describe('fs register plugin', () => {
    beforeEach(() => {
        vi.resetModules();
        registerStorageGatewayAdapterMock.mockReset();

        process.env.OR3_STORAGE_FS_ROOT = '/tmp/or3-storage';
        process.env.OR3_STORAGE_FS_TOKEN_SECRET = TEST_SECRET;
        delete process.env.OR3_STORAGE_FS_URL_TTL_SECONDS;

        (globalThis as typeof globalThis & { useRuntimeConfig?: unknown }).useRuntimeConfig = () => ({
            auth: { enabled: true, strict: false },
            storage: { enabled: true, provider: 'fs' },
            public: { auth: { enabled: true }, storage: { enabled: true, provider: 'fs' } },
        });
    });

    it('fails startup when storage root is missing', async () => {
        delete process.env.OR3_STORAGE_FS_ROOT;
        await expect(import('../register')).rejects.toThrow('Missing OR3_STORAGE_FS_ROOT.');
        expect(registerStorageGatewayAdapterMock).not.toHaveBeenCalled();
    });

    it('fails startup when token secret is missing', async () => {
        delete process.env.OR3_STORAGE_FS_TOKEN_SECRET;
        await expect(import('../register')).rejects.toThrow('Missing OR3_STORAGE_FS_TOKEN_SECRET.');
        expect(registerStorageGatewayAdapterMock).not.toHaveBeenCalled();
    });

    it.each([
        ['short secret', 'dictionary-word'],
        ['low-diversity key', Buffer.alloc(32).toString('base64url')],
    ])('fails startup when token secret is a %s', async (_case, secret) => {
        process.env.OR3_STORAGE_FS_TOKEN_SECRET = secret;
        await expect(import('../register')).rejects.toThrow(INVALID_SECRET_MESSAGE);
        expect(registerStorageGatewayAdapterMock).not.toHaveBeenCalled();
    });

    it('fails startup on invalid URL TTL', async () => {
        process.env.OR3_STORAGE_FS_URL_TTL_SECONDS = '0';
        await expect(import('../register')).rejects.toThrow(
            'OR3_STORAGE_FS_URL_TTL_SECONDS must be between 1 and 3600.',
        );
        expect(registerStorageGatewayAdapterMock).not.toHaveBeenCalled();
    });

    it('skips registration when fs provider is not active', async () => {
        (globalThis as typeof globalThis & { useRuntimeConfig?: unknown }).useRuntimeConfig = () => ({
            auth: { enabled: true, strict: false },
            storage: { enabled: true, provider: 'convex' },
            public: { auth: { enabled: true }, storage: { enabled: true, provider: 'convex' } },
        });

        await import('../register');
        expect(registerStorageGatewayAdapterMock).not.toHaveBeenCalled();
    });
});
