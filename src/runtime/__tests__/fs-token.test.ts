/**
 * Unit tests for fs-token sign/verify, expiry, and tamper detection.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { signFsToken, verifyFsToken } from '../server/storage/fs-token';

const TEST_SECRET = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const ROTATED_SECRET = 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8';
const INVALID_SECRET_MESSAGE =
    'OR3_STORAGE_FS_TOKEN_SECRET must be a random value of at least 32 characters. Generate one with openssl rand -hex 32 and restart all instances.';
const HASH = `sha256:${'a'.repeat(64)}`;

describe('fs-token', () => {
    beforeEach(() => {
        process.env.OR3_STORAGE_FS_TOKEN_SECRET = TEST_SECRET;
    });

    afterEach(() => {
        delete process.env.OR3_STORAGE_FS_TOKEN_SECRET;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('signs and verifies an upload token', () => {
        const token = signFsToken(
            {
                op: 'upload',
                workspace_id: 'ws1',
                user_id: 'user-1',
                hash: HASH,
                intent_id: 'a50bde90-5ef7-46d9-9bcd-cba3b25b2e57',
                size_bytes: 1024,
                mime_type: 'image/png',
            },
            300,
        );
        const claims = verifyFsToken(token);
        expect(claims.op).toBe('upload');
        expect(claims.workspace_id).toBe('ws1');
        expect(claims.user_id).toBe('user-1');
        expect(claims.hash).toBe(HASH);
        expect(claims.intent_id).toBe('a50bde90-5ef7-46d9-9bcd-cba3b25b2e57');
        expect(claims.size_bytes).toBe(1024);
        expect(claims.mime_type).toBe('image/png');
        expect(claims.transfer_nonce).toMatch(/^[0-9a-f-]{36}$/);
        expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    });

    it('assigns a distinct transfer nonce to each signed upload capability', () => {
        const payload = { op: 'upload' as const, workspace_id: 'ws1', user_id: 'user-1', hash: HASH, size_bytes: 1 };
        const first = verifyFsToken(signFsToken(payload, 300));
        const second = verifyFsToken(signFsToken(payload, 300));
        expect(first.transfer_nonce).not.toBe(second.transfer_nonce);
    });

    it('signs and verifies a download token', () => {
        const token = signFsToken({ op: 'download', workspace_id: 'ws2', user_id: 'user-2', hash: HASH }, 60);
        const claims = verifyFsToken(token);
        expect(claims.op).toBe('download');
        expect(claims.workspace_id).toBe('ws2');
        expect(claims.user_id).toBe('user-2');
        expect(claims.hash).toBe(HASH);
    });

    it('rejects a tampered token', () => {
        const token = signFsToken(
            { op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash: HASH, size_bytes: 1 },
            300,
        );
        const tampered = token.slice(0, -5) + 'XXXXX';
        expect(() => verifyFsToken(tampered)).toThrow();
    });

    it('rejects an expired token', () => {
        vi.useFakeTimers();
        const now = new Date('2026-02-08T00:00:00.000Z');
        vi.setSystemTime(now);

        const token = signFsToken(
            { op: 'download', workspace_id: 'ws1', user_id: 'user-1', hash: HASH },
            1,
        );

        vi.setSystemTime(new Date(now.getTime() + 3_000));
        expect(() => verifyFsToken(token)).toThrow();

        vi.useRealTimers();
    });

    it('invalidates old tokens on rotation and accepts newly issued tokens', () => {
        const token = signFsToken(
            { op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash: HASH, size_bytes: 1 },
            300,
        );
        process.env.OR3_STORAGE_FS_TOKEN_SECRET = ROTATED_SECRET;
        expect(() => verifyFsToken(token)).toThrow();

        const rotatedToken = signFsToken(
            { op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash: HASH, size_bytes: 1 },
            300,
        );
        expect(verifyFsToken(rotatedToken).op).toBe('upload');
    });

    it.each([
        ['short secret', 'dictionary-word'],
        ['low-diversity key', Buffer.alloc(32).toString('base64url')],
    ])('refuses to sign with a %s', (_case, secret) => {
        process.env.OR3_STORAGE_FS_TOKEN_SECRET = secret;
        expect(() =>
            signFsToken({ op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash: HASH, size_bytes: 1 }, 300),
        ).toThrow(INVALID_SECRET_MESSAGE);
    });

    it('throws when secret is not configured (sign)', () => {
        delete process.env.OR3_STORAGE_FS_TOKEN_SECRET;
        expect(() =>
            signFsToken({ op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash: HASH, size_bytes: 1 }, 300),
        ).toThrow('Missing OR3_STORAGE_FS_TOKEN_SECRET');
    });

    it('throws when secret is not configured (verify)', () => {
        const token = signFsToken(
            { op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash: HASH, size_bytes: 1 },
            300,
        );
        delete process.env.OR3_STORAGE_FS_TOKEN_SECRET;
        expect(() => verifyFsToken(token)).toThrow('Missing OR3_STORAGE_FS_TOKEN_SECRET');
    });

    it('preserves optional fields as undefined when not set', () => {
        const token = signFsToken(
            { op: 'download', workspace_id: 'ws1', user_id: 'user-1', hash: HASH },
            300,
        );
        const claims = verifyFsToken(token);
        expect(claims.size_bytes).toBeUndefined();
        expect(claims.mime_type).toBeUndefined();
    });

    it('rejects payloads with invalid hash claim', () => {
        const token = signFsToken(
            { op: 'download', workspace_id: 'ws1', user_id: 'user-1', hash: `sha1:${'a'.repeat(40)}` },
            300,
        );
        expect(() => verifyFsToken(token)).toThrow('Invalid hash');
    });

    it('rejects upload token payloads missing size_bytes', () => {
        const malformedToken = jwt.sign(
            { op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash: HASH },
            TEST_SECRET,
            { algorithm: 'HS256', expiresIn: 300 },
        );
        expect(() => verifyFsToken(malformedToken)).toThrow('Missing size_bytes claim');
    });

    it('rejects upload token payloads missing a transfer nonce', () => {
        const malformedToken = jwt.sign(
            { op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash: HASH, size_bytes: 1 },
            TEST_SECRET,
            { algorithm: 'HS256', expiresIn: 300 },
        );
        expect(() => verifyFsToken(malformedToken)).toThrow('Missing transfer_nonce claim');
    });

    it('rejects a malformed upload intent claim', () => {
        const token = signFsToken({
            op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash: HASH,
            intent_id: 'not-an-intent', size_bytes: 1, mime_type: 'text/plain',
        }, 300);
        expect(() => verifyFsToken(token)).toThrow('Invalid intent_id claim');
    });
});
