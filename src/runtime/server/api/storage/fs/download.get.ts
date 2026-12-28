/**
 * GET /api/storage/fs/download?token=...
 *
 * Streams a file from the filesystem. Token is verified for
 * operation scope, workspace, and hash.
 */
import { eventHandler, getQuery, createError, sendStream as sendH3Stream, setResponseHeader, type H3Event } from 'h3';
import { Readable } from 'node:stream';
import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { requireStorageWorkspaceAccess } from '~~/server/utils/storage/workspace-access';
import { requireCan } from '~~/server/auth/can';
import { resolveSessionContext } from '~~/server/auth/session';
import { verifyFsToken } from '../../../storage/fs-token';
import { openFsObjectForDownload, resolveFsObjectPath } from '../../../storage/fs-paths';
import { applyDownloadRange } from '../../../storage/download-range';

function sendStream(event: H3Event, stream: Readable) {
    if (!event.web) return sendH3Stream(event, stream);
    // Implicit conversion to a Web response uses an async iterator. Cancellation
    // before its first read never starts the iterator or closes the file.
    const body = Readable.toWeb(stream, {
        strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
    });
    return sendH3Stream(event, body as unknown as ReadableStream<Uint8Array>);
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

    if (claims.op !== 'download') {
        throw createError({ statusCode: 403, statusMessage: 'Invalid operation token' });
    }

    const session = await resolveSessionContext(event);
    if (!session.authenticated || !session.user) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }
    if (claims.user_id !== session.user.id) {
        throw createError({ statusCode: 403, statusMessage: 'Invalid token subject' });
    }
    requireCan(session, 'workspace.read', {
        kind: 'workspace',
        id: claims.workspace_id,
    });

    await requireStorageWorkspaceAccess(event, session, claims.workspace_id, 'workspace.read');

    const root = process.env.OR3_STORAGE_FS_ROOT;
    if (!root) throw createError({ statusCode: 500, statusMessage: 'Storage root not configured' });
    if (!isAbsolute(root)) throw createError({ statusCode: 500, statusMessage: 'Storage root must be absolute' });

    let filePath: string;
    try {
        filePath = resolveFsObjectPath(root, claims.workspace_id, claims.hash);
    } catch {
        throw createError({ statusCode: 400, statusMessage: 'Invalid path parameters' });
    }

    let fileHandle;
    try {
        fileHandle = await openFsObjectForDownload(root, filePath);
    } catch {
        throw createError({ statusCode: 404, statusMessage: 'File not found' });
    }

    const normalizedMime = claims.mime_type?.split(';', 1)[0]?.trim().toLowerCase();
    const safeInlineMime = normalizedMime === 'image/png' ||
        normalizedMime === 'image/jpeg' ||
        normalizedMime === 'image/webp' ||
        normalizedMime === 'image/gif' ||
        normalizedMime === 'application/pdf';
    const safeMime = safeInlineMime ? normalizedMime : 'application/octet-stream';
    const disposition = safeInlineMime && claims.disposition === 'inline'
        ? 'inline'
        : 'attachment';
    const filename = (claims.filename ?? 'download')
        .replace(/[\u0000-\u001f\u007f]/g, '_')
        .replace(/[\\/]+/g, '_')
        .slice(0, 180)
        // The filename limit can split a surrogate pair here or during presign.
        // Unicode mode matches lone surrogates only, leaving complete pairs intact.
        .replace(/[\uD800-\uDFFF]/gu, '') || 'download';
    setResponseHeader(event, 'Content-Type', safeMime);
    setResponseHeader(event, 'Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(filename)}`);
    setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
    setResponseHeader(event, 'Cache-Control', 'private, no-store');

    try {
        const stat = await fileHandle.stat();
        const validator = createHash('sha256').update(JSON.stringify([claims.hash, stat.size, stat.ino, stat.mtimeMs, stat.ctimeMs])).digest('hex');
        const range = applyDownloadRange(event, stat.size, `"${validator}"`);
        const response = event.node.res;
        if (response.destroyed) throw createError({ statusCode: 499, statusMessage: 'Download cancelled' });
        const stream = fileHandle.createReadStream(range ?? undefined);
        if (response.socket) {
            // H3 unpipes a closed response, but a paused file stream still owns its descriptor.
            const cancel = () => {
                if (!stream.readableEnded) stream.destroy(createError({ statusCode: 499, statusMessage: 'Download cancelled' }));
            };
            response.once('close', cancel);
            stream.once('close', () => response.off('close', cancel));
        }
        return sendStream(event, stream);
    } catch (error) {
        await fileHandle.close();
        throw error;
    }
});
