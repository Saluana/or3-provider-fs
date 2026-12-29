/**
 * PUT /api/storage/fs/upload?token=...
 *
 * Receives a binary body and writes it atomically to the filesystem
 * using temp-file + rename. Token is verified for operation scope,
 * workspace, hash, and optional size constraint.
 */
import { eventHandler, getHeader, getQuery, createError } from 'h3';
import type { H3Event } from 'h3';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, mkdir, rename, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { requireStorageWorkspaceAccess } from '~~/server/utils/storage/workspace-access';
import { requireCan } from '~~/server/auth/can';
import { resolveSessionContext } from '~~/server/auth/session';
import { createFsHashDigestVerifier, requireFsHash } from '../../../storage/fs-hash';
import { verifyFsToken } from '../../../storage/fs-token';
import { openFsObjectForDownload, resolveFsObjectPath } from '../../../storage/fs-paths';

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

/** MD5 does not bind the bytes: a replayed or second token could swap a
 * same-length collision under a committed file. Backup restores still need
 * these identities, so an MD5 upload may create the object but never replace
 * it. A retry succeeds only when the stored bytes match by SHA-256. */
async function publishLegacyObject(root: string, temp: string, target: string, sha256: string): Promise<void> {
    try {
        await link(temp, target);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const file = await openFsObjectForDownload(root, target);
        const existing = createHash('sha256');
        try {
            for await (const chunk of file.createReadStream({ autoClose: false })) existing.update(chunk);
        } finally {
            await file.close();
        }
        if (existing.digest('hex') !== sha256) {
            throw new UploadValidationError(409, 'Object already exists with different content');
        }
    }
    await unlink(temp);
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

    // Atomic write: temp → rename (or an exclusive link for legacy MD5)
    const temp = `${target}.tmp-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const bodyStream = getRequestBodyStream(event);
    if (!bodyStream) throw createError({ statusCode: 400, statusMessage: 'Missing upload body' });

    const digest = createFsHashDigestVerifier(claims.hash);
    const legacyDigest = requireFsHash(claims.hash).algorithm === 'md5' ? createHash('sha256') : undefined;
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
            legacyDigest?.update(data);
            callback(null, data);
        },
    });

    await mkdir(dirname(target), { recursive: true });
    try {
        await pipeline(bodyStream, verifier, createWriteStream(temp, { flags: 'wx' }));

        if (!digest.finalize()) {
            throw new UploadValidationError(400, 'Hash mismatch');
        }

        if (legacyDigest) await publishLegacyObject(root, temp, target, legacyDigest.digest('hex'));
        else await rename(temp, target);
    } catch (err) {
        // Clean up temp on failure
        await unlink(temp).catch(() => {});
        if (err instanceof UploadValidationError) {
            throw createError({ statusCode: err.statusCode, statusMessage: err.message });
        }
        throw createError({ statusCode: 500, statusMessage: 'Write failed' });
    }

    return { ok: true, storage_id: `${claims.workspace_id}:${claims.hash}` };
});
