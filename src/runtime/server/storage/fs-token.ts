/**
 * @module fs-token
 *
 * Signed JWT tokens for short-lived upload/download authorization.
 * Tokens encode the operation type, workspace scope, content hash,
 * and optional size/mime constraints. Verified at endpoint level.
 */
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { parseFsHash } from './fs-hash';
import { parseFsTokenSecret } from './fs-token-secret';

export interface FsStorageTokenPayload {
    op: 'upload' | 'download';
    workspace_id: string;
    user_id: string;
    hash: string;
    size_bytes?: number;
    mime_type?: string;
    intent_id?: string;
    transfer_nonce?: string;
    disposition?: 'inline' | 'attachment';
    filename?: string;
}

export type VerifiedFsStorageTokenPayload = FsStorageTokenPayload & { exp: number; iat: number } & (
    { op: 'upload'; size_bytes: number; transfer_nonce: string } |
    { op: 'download' }
);

const SAFE_WORKSPACE_ID = /^[a-zA-Z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function getSecret(): string {
    const secret = process.env.OR3_STORAGE_FS_TOKEN_SECRET;
    if (!secret) throw new Error('Missing OR3_STORAGE_FS_TOKEN_SECRET');
    return parseFsTokenSecret(secret);
}

function assertTokenPayload(
    payload: unknown
): asserts payload is VerifiedFsStorageTokenPayload {
    if (!payload || typeof payload !== 'object') {
        throw new Error('Invalid token payload');
    }
    const candidate = payload as Record<string, unknown>;

    if (candidate.op !== 'upload' && candidate.op !== 'download') {
        throw new Error('Invalid token operation');
    }

    if (typeof candidate.workspace_id !== 'string' || !SAFE_WORKSPACE_ID.test(candidate.workspace_id)) {
        throw new Error('Invalid workspace ID');
    }

    if (typeof candidate.user_id !== 'string' || candidate.user_id.trim().length === 0) {
        throw new Error('Invalid user ID');
    }

    if (typeof candidate.hash !== 'string' || !parseFsHash(candidate.hash)) {
        throw new Error('Invalid hash');
    }

    if (
        candidate.intent_id !== undefined &&
        (candidate.op !== 'upload' || typeof candidate.intent_id !== 'string' || !UUID.test(candidate.intent_id))
    ) {
        throw new Error('Invalid intent_id claim');
    }

    const sizeBytes = candidate.size_bytes;
    if (candidate.op === 'upload' && sizeBytes === undefined) {
        throw new Error('Missing size_bytes claim');
    }

    if (candidate.op === 'upload' && candidate.transfer_nonce === undefined) {
        throw new Error('Missing transfer_nonce claim');
    }

    if (candidate.transfer_nonce !== undefined &&
        (typeof candidate.transfer_nonce !== 'string' || !UUID.test(candidate.transfer_nonce))) {
        throw new Error('Invalid transfer_nonce claim');
    }

    if (
        sizeBytes !== undefined &&
        (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0 || !Number.isInteger(sizeBytes))
    ) {
        throw new Error('Invalid size_bytes claim');
    }

    if (
        candidate.mime_type !== undefined &&
        (typeof candidate.mime_type !== 'string' || candidate.mime_type.trim().length === 0)
    ) {
        throw new Error('Invalid mime_type claim');
    }
    if (candidate.intent_id !== undefined && candidate.mime_type === undefined) {
        throw new Error('Missing mime_type claim');
    }

    if (
        candidate.disposition !== undefined &&
        candidate.disposition !== 'inline' &&
        candidate.disposition !== 'attachment'
    ) {
        throw new Error('Invalid disposition claim');
    }
    if (
        candidate.filename !== undefined &&
        (typeof candidate.filename !== 'string' || candidate.filename.length === 0 || /[\r\n]/.test(candidate.filename))
    ) {
        throw new Error('Invalid filename claim');
    }

    if (typeof candidate.exp !== 'number' || typeof candidate.iat !== 'number') {
        throw new Error('Invalid token timestamps');
    }
}

/**
 * Sign a short-lived token for an fs storage operation.
 */
export function signFsToken(payload: FsStorageTokenPayload, ttlSeconds: number): string {
    const claims = payload.op === 'upload' && payload.transfer_nonce === undefined
        ? { ...payload, transfer_nonce: randomUUID() }
        : payload;
    return jwt.sign(claims, getSecret(), { algorithm: 'HS256', expiresIn: ttlSeconds });
}

/**
 * Verify and decode an fs storage token.
 * Throws on expired, tampered, or malformed tokens.
 */
export function verifyFsToken(token: string): VerifiedFsStorageTokenPayload {
    const verified = jwt.verify(token, getSecret(), { algorithms: ['HS256'] });
    assertTokenPayload(verified);
    return verified;
}
