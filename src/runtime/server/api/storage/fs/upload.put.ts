/**
 * PUT /api/storage/fs/upload?token=...
 *
 * Receives a binary body and writes it atomically to the filesystem
 * using temp-file + rename. Token is verified for operation scope,
 * workspace, hash, and optional size constraint.
 */
import { eventHandler, getHeader, getQuery, createError } from 'h3';
import type { H3Event } from 'h3';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { requireStorageWorkspaceAccess } from '~~/server/utils/storage/workspace-access';
import { requireCan } from '~~/server/auth/can';
import { resolveSessionContext } from '~~/server/auth/session';
import { createFsHashDigestVerifier } from '../../../storage/fs-hash';
import { verifyFsToken } from '../../../storage/fs-token';
import { resolveFsObjectPath } from '../../../storage/fs-paths';

class UploadValidationError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
        super(message);
        this.statusCode = statusCode;
    }
}

function normalizeMime(value: string | undefined): string | undefined {
    if (!value) return undefined;
    const mime = value.split(';', 1)[0]?.trim().toLowerCase();
    return mime || undefined;
}

function getRequestBodyStream(event: H3Event): Readable | null {
    // H3's Web adapter also supplies a Node request shim that never emits the body.
    if (event.web?.request) {
        const body = event.web.request.body;
        return body ? Readable.fromWeb(body as NodeReadableStream) : Readable.from([]);
    }
    const nodeReq = event?.node?.req;
    if (nodeReq && typeof nodeReq.pipe === 'function') {
        return nodeReq as Readable;
    }

    const webBody = (event as unknown as { req?: { body?: NodeReadableStream | null } })?.req?.body;
    if (webBody) {
        return Readable.fromWeb(webBody);
    }

    return null;
}

export default eventHandler(async (event) => {
    const token = String(getQuery(event).token || '');
    if (!token) throw createError({ statusCode: 400, statusMessage: 'Missing token' });

    let claims;
    try {
        claims = verifyFsToken(token);
    } catch {
        throw createError({ statusCode: 403, statusMessage: 'Invalid or expired token' });
    }

    if (claims.op !== 'upload') {
        throw createError({ statusCode: 403, statusMessage: 'Invalid operation token' });
    }

    const session = await resolveSessionContext(event);
    if (!session.authenticated || !session.user) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }
    if (claims.user_id !== session.user.id) {
        throw createError({ statusCode: 403, statusMessage: 'Invalid token subject' });
    }
    requireCan(session, 'workspace.write', {
        kind: 'workspace',
        id: claims.workspace_id,
    });

    await requireStorageWorkspaceAccess(event, session, claims.workspace_id, 'workspace.write');

    const root = process.env.OR3_STORAGE_FS_ROOT;
    if (!root) throw createError({ statusCode: 500, statusMessage: 'Storage root not configured' });
    if (!isAbsolute(root)) throw createError({ statusCode: 500, statusMessage: 'Storage root must be absolute' });

    let target: string;
    try {
        target = resolveFsObjectPath(root, claims.workspace_id, claims.hash);
    } catch {
        throw createError({ statusCode: 400, statusMessage: 'Invalid path parameters' });
    }

    const expectedMime = normalizeMime(claims.mime_type);
    const requestMime = normalizeMime(getHeader(event, 'content-type'));
    if (expectedMime) {
        if (!requestMime || requestMime !== expectedMime) {
            throw createError({ statusCode: 415, statusMessage: 'Content type mismatch' });
        }
    }

    const transferIdentity = claims.intent_id
        ? `${claims.intent_id}-${claims.transfer_nonce}`
        : claims.transfer_nonce;
    const claimPath = `${target}.tmp-claim-${transferIdentity}`;
    const temp = `${target}.tmp-upload-${claims.transfer_nonce}`;

    await mkdir(dirname(target), { recursive: true });
    let claimCreated = false;
    try {
        const claim = await open(claimPath, 'wx', 0o600);
        claimCreated = true;
        try {
            await claim.writeFile(JSON.stringify({
                intent_id: claims.intent_id,
                transfer_nonce: claims.transfer_nonce,
                expires_at: claims.exp,
            }));
            await claim.sync();
        } finally {
            await claim.close();
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw createError({ statusCode: 409, statusMessage: 'Upload transfer already claimed' });
        }
        if (claimCreated) await unlink(claimPath).catch(() => undefined);
        throw createError({ statusCode: 500, statusMessage: 'Unable to claim upload transfer' });
    }

    const bodyStream = getRequestBodyStream(event);
    if (!bodyStream) {
        await unlink(claimPath).catch(() => undefined);
        throw createError({ statusCode: 400, statusMessage: 'Missing upload body' });
    }

    const deadlineMs = claims.exp * 1000 - Date.now();
    if (deadlineMs <= 0) {
        await unlink(claimPath).catch(() => undefined);
        throw createError({ statusCode: 403, statusMessage: 'Invalid or expired token' });
    }
    const deadline = new AbortController();
    const deadlineTimer = setTimeout(() => deadline.abort(), deadlineMs);
    deadlineTimer.unref();

    const digest = createFsHashDigestVerifier(claims.hash);
    const maxBytes = claims.size_bytes;
    let writtenBytes = 0;
    const verifier = new Transform({
        transform(chunk, _encoding, callback) {
            const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            writtenBytes += data.length;

            if (maxBytes !== undefined && writtenBytes > maxBytes) {
                callback(new UploadValidationError(413, 'Payload too large'));
                return;
            }

            digest.update(data);
            callback(null, data);
        },
    });

    try {
        await pipeline(bodyStream, verifier, createWriteStream(temp, { flags: 'wx', mode: 0o600 }), {
            signal: deadline.signal,
        });

        if (!digest.finalize()) {
            throw new UploadValidationError(400, 'Hash mismatch');
        }

        await rename(temp, target);
    } catch (err) {
        await unlink(temp).catch(() => {});
        await unlink(claimPath).catch(() => {});
        if (deadline.signal.aborted) {
            throw createError({ statusCode: 408, statusMessage: 'Upload expired' });
        }
        if (err instanceof UploadValidationError) {
            throw createError({ statusCode: err.statusCode, statusMessage: err.message });
        }
        throw createError({ statusCode: 500, statusMessage: 'Write failed' });
    } finally {
        clearTimeout(deadlineTimer);
    }

    // Keep the one-time claim until the signed capability expires. The timer
    // only reclaims the tiny marker; the JWT deadline remains authoritative.
    const claimCleanupTimer = setTimeout(() => {
        void unlink(claimPath).catch(() => undefined);
    }, Math.max(1, claims.exp * 1000 - Date.now()));
    claimCleanupTimer.unref();

    return { ok: true, storage_id: `${claims.workspace_id}:${claims.hash}` };
});
