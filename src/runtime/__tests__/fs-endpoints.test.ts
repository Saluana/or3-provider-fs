import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { link, mkdtemp, mkdir, readFile, readdir, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, toWebHandler, type H3Event } from 'h3';
import downloadHandler from '../server/api/storage/fs/download.get';
import uploadHandler from '../server/api/storage/fs/upload.put';
import { resolveFsObjectPath } from '../server/storage/fs-paths';
import { signFsToken, verifyFsToken } from '../server/storage/fs-token';
import { FsStorageGatewayAdapter } from '../server/storage/fs-storage-gateway-adapter';

vi.mock(import('node:fs/promises'), async importOriginal => {
    const fs = await importOriginal();
    return { ...fs, link: vi.fn(fs.link) };
});

const requireCanMock = vi.hoisted(() => vi.fn());
const resolveSessionContextMock = vi.hoisted(() => vi.fn());
const getActiveSyncGatewayAdapterMock = vi.hoisted(() => vi.fn());

vi.mock('~~/server/auth/can', () => ({
    requireCan: requireCanMock as unknown,
}));

vi.mock('~~/server/auth/session', () => ({
    resolveSessionContext: resolveSessionContextMock as unknown,
    getAuthorizationRevision: () => 0,
}));

vi.mock('~~/server/sync/gateway/registry', () => ({
    getActiveSyncGatewayAdapter: getActiveSyncGatewayAdapterMock as unknown,
}));

const membership = vi.hoisted(() => vi.fn());
vi.mock('~~/server/auth/store/registry', () => ({ getAuthWorkspaceStore: () => ({ listUserWorkspaces: membership }) }));

const TEST_SECRET = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';

let storageRoot: string;

function makeSha256Hash(input: Buffer): string {
    return `sha256:${createHash('sha256').update(input).digest('hex')}`;
}

async function readNodeStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

function createMockEvent(input: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: Buffer;
}): H3Event {
    const requestUrl = `http://localhost${input.path}`;
    const requestHeaders = new Headers(input.headers ?? {});
    const reqWeb = new Request(requestUrl, {
        method: input.method,
        headers: requestHeaders,
        body: input.body,
        duplex: 'half',
    } as RequestInit);

    const req = Readable.from(input.body ? [input.body] : []) as Readable & {
        method?: string;
        url?: string;
        headers?: Record<string, string>;
        connection?: { encrypted?: boolean };
    };
    req.method = input.method;
    req.url = input.path;
    req.headers = Object.fromEntries(
        Object.entries(input.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    req.connection = { encrypted: false };

    const responseHeaders = new Map<string, string | string[]>();
    const res = {
        setHeader(name: string, value: string | string[]) {
            responseHeaders.set(name.toLowerCase(), value);
        },
        getHeader(name: string) {
            return responseHeaders.get(name.toLowerCase());
        },
        removeHeader(name: string) {
            responseHeaders.delete(name.toLowerCase());
        },
        getHeaders() {
            return Object.fromEntries(responseHeaders.entries());
        },
    };

    const resWeb = {
        status: 200,
        statusText: '',
        headers: new Headers(),
    };

    return {
        path: input.path,
        context: {},
        req: reqWeb,
        res: resWeb,
        node: {
            req,
            res,
        },
    } as unknown as H3Event;
}

async function waitForFile(path: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
        try {
            await stat(path);
            return;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    throw new Error(`Timed out waiting for ${path}`);
}

function useNodeBody(event: H3Event, body: Readable, path: string, headers: Record<string, string>): void {
    Object.assign(body, {
        method: 'PUT',
        url: path,
        headers: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])),
        connection: { encrypted: false },
    });
    event.node.req = body as unknown as typeof event.node.req;
}

describe('fs upload/download handlers', () => {
    beforeEach(async () => {
        storageRoot = await mkdtemp(join(tmpdir(), 'or3-fs-endpoint-'));
        process.env.OR3_STORAGE_FS_ROOT = storageRoot;
        process.env.OR3_STORAGE_FS_TOKEN_SECRET = TEST_SECRET;

        vi.stubGlobal('useRuntimeConfig', () => ({ sync: { provider: 'sqlite' } }));
        membership.mockResolvedValue([{ id: 'ws1', name: 'Workspace', role: 'owner' }]);
        resolveSessionContextMock.mockResolvedValue({
            authenticated: true,
            user: { id: 'user-1' },
            workspace: { id: 'ws1', name: 'Workspace' },
            role: 'owner',
        });
        requireCanMock.mockReset();
        getActiveSyncGatewayAdapterMock.mockReset().mockReturnValue({
            pull: vi.fn().mockResolvedValue({
                changes: [],
                nextCursor: 0,
                hasMore: false,
            }),
        });
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        delete process.env.OR3_STORAGE_FS_ROOT;
        delete process.env.OR3_STORAGE_FS_TOKEN_SECRET;
        requireCanMock.mockReset();
        resolveSessionContextMock.mockReset();
        getActiveSyncGatewayAdapterMock.mockReset();
        await rm(storageRoot, { recursive: true, force: true });
    });

    it.each(['upload', 'download'] as const)('checks current membership before %s even with a cached owner session', async op => {
        const bytes = Buffer.from('membership fixture');
        const hash = makeSha256Hash(bytes);
        const token = signFsToken({ op, workspace_id: 'ws1', user_id: 'user-1', hash, size_bytes: bytes.length }, 300);
        const path = resolveFsObjectPath(storageRoot, 'ws1', hash);
        if (op === 'download') {
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, bytes);
        }
        membership.mockResolvedValue([]);
        const event = createMockEvent({ method: op === 'upload' ? 'PUT' : 'GET',
            path: '/api/storage/fs/' + op + '?token=' + encodeURIComponent(token),
            body: op === 'upload' ? bytes : undefined });
        await expect((op === 'upload' ? uploadHandler : downloadHandler)(event)).rejects.toMatchObject({ statusCode: 403 });
        if (op === 'upload') await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects upload when digest does not match token hash', async () => {
        const payload = Buffer.from('tampered-content');
        const hash = makeSha256Hash(Buffer.from('different-content'));
        const token = signFsToken(
            {
                op: 'upload',
                workspace_id: 'ws1',
                user_id: 'user-1',
                hash,
                size_bytes: payload.length,
                mime_type: 'text/plain',
            },
            300,
        );

        const event = createMockEvent({
            method: 'PUT',
            path: `/api/storage/fs/upload?token=${encodeURIComponent(token)}`,
            headers: {
                'content-type': 'text/plain',
            },
            body: payload,
        });

        await expect(uploadHandler(event)).rejects.toMatchObject({
            statusCode: 400,
            statusMessage: 'Hash mismatch',
        });
    });

    // Failure: MD5 collides, so a second or replayed token could swap the bytes
    // of a committed file. The pair is the published Wang et al. collision.
    it('never replaces a committed MD5 file with a colliding one', async () => {
        const original = Buffer.from('d131dd02c5e6eec4693d9a0698aff95c2fcab58712467eab4004583eb8fb7f89'
            + '55ad340609f4b30283e488832571415a085125e8f7cdc99fd91dbdf280373c5b'
            + 'd8823e3156348f5bae6dacd436c919c6dd53e2b487da03fd02396306d248cda0'
            + 'e99f33420f577ee8ce54b67080a80d1ec69821bcb6a8839396f9652b6ff72a70', 'hex');
        const collision = Buffer.from(original);
        for (const index of [19, 45, 59, 83, 109, 123]) collision[index]! ^= 0x80;
        const md5 = (bytes: Buffer) => createHash('md5').update(bytes).digest('hex');
        expect(md5(collision)).toBe(md5(original));
        expect(collision.equals(original)).toBe(false);

        const hash = `md5:${md5(original)}`;
        const adapter = new FsStorageGatewayAdapter();
        const { url } = await adapter.presignUpload({} as H3Event, {
            workspaceId: 'ws1', hash, mimeType: 'text/plain', sizeBytes: original.length,
        });
        const upload = (body: Buffer) => uploadHandler(createMockEvent({
            method: 'PUT', path: url, headers: { 'content-type': 'text/plain' }, body,
        }));

        // Restoring a legacy file into a new workspace still works, and so does a retry.
        await expect(upload(original)).resolves.toMatchObject({ ok: true });
        await adapter.commit({} as H3Event, { workspace_id: 'ws1', hash });
        await expect(upload(original)).resolves.toMatchObject({ ok: true });
        await expect(upload(collision)).rejects.toMatchObject({ statusCode: 409 });

        const target = resolveFsObjectPath(storageRoot, 'ws1', hash);
        await expect(readFile(target)).resolves.toEqual(original);
        expect((await readdir(dirname(target))).filter(name => name.includes('.tmp-'))).toEqual([]);
    });

    it('repairs a damaged SHA-256 file from verified bytes', async () => {
        const payload = Buffer.from('expected upload');
        const hash = makeSha256Hash(payload);
        const target = resolveFsObjectPath(storageRoot, 'ws1', hash);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, 'damaged content');
        const token = signFsToken({ op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash, size_bytes: payload.length }, 300);
        await expect(uploadHandler(createMockEvent({
            method: 'PUT', path: `/api/storage/fs/upload?token=${encodeURIComponent(token)}`, body: payload,
        }))).resolves.toMatchObject({ ok: true });
        await expect(readFile(target)).resolves.toEqual(payload);
    });

    it('allows only one in-flight allocation for a signed upload capability', async () => {
        const payload = Buffer.from('single claimed transfer');
        const hash = makeSha256Hash(payload);
        const token = signFsToken({
            op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash,
            size_bytes: payload.length, mime_type: 'text/plain',
        }, 300);
        const path = `/api/storage/fs/upload?token=${encodeURIComponent(token)}`;
        const headers = { 'content-type': 'text/plain' };
        const target = resolveFsObjectPath(storageRoot, 'ws1', hash);
        const claims = verifyFsToken(token);
        if (claims.op !== 'upload') throw new Error('Expected upload claims');
        const nonce = claims.transfer_nonce;
        const firstBody = new PassThrough();
        const firstEvent = createMockEvent({ method: 'PUT', path, headers });
        useNodeBody(firstEvent, firstBody, path, headers);

        const firstUpload = uploadHandler(firstEvent);
        await waitForFile(`${target}.tmp-claim-${nonce}`);

        let replayBodyRead = false;
        const replayBody = new Readable({
            read() {
                replayBodyRead = true;
                this.push(payload);
                this.push(null);
            },
        });
        const replayEvent = createMockEvent({ method: 'PUT', path, headers });
        useNodeBody(replayEvent, replayBody, path, headers);
        await expect(uploadHandler(replayEvent))
            .rejects.toMatchObject({ statusCode: 409, statusMessage: 'Upload transfer already claimed' });
        expect(replayBodyRead).toBe(false);

        firstBody.end(payload);
        await expect(firstUpload).resolves.toEqual({ ok: true, storage_id: `ws1:${hash}` });
        await expect(stat(`${target}.tmp-claim-${nonce}`)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(uploadHandler(createMockEvent({ method: 'PUT', path, headers, body: payload })))
            .resolves.toMatchObject({ ok: true });
        await expect(readFile(target)).resolves.toEqual(payload);
    });

    it('releases a reservation on disconnect and allows a fresh reservation after a crash', async () => {
        const payload = Buffer.from('resumable upload');
        const hash = makeSha256Hash(payload);
        const target = resolveFsObjectPath(storageRoot, 'ws1', hash);
        const headers = { 'content-type': 'text/plain' };
        const intent = randomUUID();
        getActiveSyncGatewayAdapterMock.mockReturnValue({
            reserveUploadIntent: vi.fn(), consumeUploadIntent: vi.fn().mockResolvedValue(undefined),
        });
        const sign = (intent_id: string) => signFsToken({
            op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash, intent_id,
            size_bytes: payload.length, mime_type: 'text/plain',
        }, 300);
        const url = (token: string) => '/api/storage/fs/upload?token=' + encodeURIComponent(token);
        const put = (token: string) => uploadHandler(createMockEvent({
            method: 'PUT', path: url(token), headers, body: payload,
        }));
        const token = sign(intent);
        const body = new PassThrough();
        const request = createMockEvent({ method: 'PUT', path: url(token), headers });
        useNodeBody(request, body, url(token), headers);
        const interrupted = uploadHandler(request);
        await once(body, 'resume');
        await expect(put(sign(intent))).rejects.toMatchObject({ statusCode: 409 });
        body.destroy(new Error('connection reset'));
        await expect(interrupted).rejects.toMatchObject({ statusCode: 500 });
        await expect(put(token)).resolves.toMatchObject({ ok: true });

        // State left on disk by a terminated worker must not be stolen.
        const abandoned = `${target}.tmp-claim-${intent}`;
        await writeFile(abandoned, '');
        await expect(put(token)).rejects.toMatchObject({ statusCode: 409 });
        await expect(put(sign(randomUUID()))).resolves.toMatchObject({ ok: true });
        await expect(readFile(target)).resolves.toEqual(payload);
    });

    it('removes the claim and partial file when the upload deadline aborts the stream', async () => {
        const hash = makeSha256Hash(Buffer.from('partial upload'));
        const token = signFsToken({
            op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash, size_bytes: 14,
        }, 300);
        const path = '/api/storage/fs/upload?token=' + encodeURIComponent(token);
        const target = resolveFsObjectPath(storageRoot, 'ws1', hash);
        const nonce = verifyFsToken(token).transfer_nonce;
        const request = createMockEvent({ method: 'PUT', path });
        const body = new PassThrough();
        useNodeBody(request, body, path, {});
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const result = expect(uploadHandler(request)).rejects.toMatchObject({ statusCode: 408 });
            await once(body, 'resume');
            body.write('partial');
            await vi.advanceTimersByTimeAsync(301_000);
            await result;
            for (const file of [target, `${target}.tmp-claim-${nonce}`, `${target}.tmp-upload-${nonce}`]) {
                await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it('releases a failed transfer claim so the same upload can retry', async () => {
        const payload = Buffer.from('retry after hash mismatch');
        const hash = makeSha256Hash(payload);
        const token = signFsToken({
            op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash,
            size_bytes: payload.length, mime_type: 'text/plain',
        }, 300);
        const path = `/api/storage/fs/upload?token=${encodeURIComponent(token)}`;
        const headers = { 'content-type': 'text/plain' };
        const tampered = Buffer.from(payload);
        tampered[0] = tampered[0]! ^ 1;

        await expect(uploadHandler(createMockEvent({ method: 'PUT', path, headers, body: tampered })))
            .rejects.toMatchObject({ statusCode: 400, statusMessage: 'Hash mismatch' });
        await expect(uploadHandler(createMockEvent({ method: 'PUT', path, headers, body: payload })))
            .resolves.toEqual({ ok: true, storage_id: `ws1:${hash}` });
    });

    it('accepts bare sha256 hash tokens and resolves object path safely', async () => {
        const payload = Buffer.from('hello bare hash');
        const bareHash = createHash('sha256').update(payload).digest('hex');
        const token = signFsToken(
            {
                op: 'upload',
                workspace_id: 'ws1',
                user_id: 'user-1',
                hash: bareHash,
                size_bytes: payload.length,
                mime_type: 'text/plain',
            },
            300,
        );

        const event = createMockEvent({
            method: 'PUT',
            path: `/api/storage/fs/upload?token=${encodeURIComponent(token)}`,
            headers: { 'content-type': 'text/plain' },
            body: payload,
        });

        await expect(uploadHandler(event)).resolves.toEqual({
            ok: true,
            storage_id: `ws1:${bareHash}`,
        });

        const objectPath = resolveFsObjectPath(storageRoot, 'ws1', bareHash);
        await expect(readFile(objectPath)).resolves.toEqual(payload);
    });

    it('reads a committed chat attachment using the bare hash storage ID returned by upload', async () => {
        const payload = Buffer.from('legacy chat attachment');
        const hash = createHash('sha256').update(payload).digest('hex');
        const workspaceId = 'ws1';
        const adapter = new FsStorageGatewayAdapter();
        const event = {} as H3Event;
        const { url, storageId } = await adapter.presignUpload(event, {
            workspaceId, hash, sizeBytes: payload.length, mimeType: 'text/plain',
        });
        expect(storageId).toBe(`ws1:${hash}`);
        await expect(uploadHandler(createMockEvent({
            method: 'PUT', path: url, headers: { 'content-type': 'text/plain' }, body: payload,
        }))).resolves.toMatchObject({ storage_id: storageId });
        await adapter.commit(event, { workspace_id: workspaceId, hash, storage_id: storageId });
        for (const digest of [hash, `sha256:${hash}`]) {
            const response = await adapter.readChatAttachment(event, { workspaceId, hash: digest, storageId: storageId! });
            expect(Buffer.from(await response.arrayBuffer())).toEqual(payload);
        }
        for (const other of [`other:${hash}`, `ws1:${'b'.repeat(64)}`]) {
            await expect(adapter.readChatAttachment(event, { workspaceId, hash, storageId: other }))
                .rejects.toMatchObject({ statusCode: 404 });
        }
    });

    it('rejects upload for token subject mismatch', async () => {
        const payload = Buffer.from('subject mismatch');
        const hash = makeSha256Hash(payload);
        const token = signFsToken(
            {
                op: 'upload',
                workspace_id: 'ws1',
                user_id: 'different-user',
                hash,
                size_bytes: payload.length,
                mime_type: 'text/plain',
            },
            300,
        );

        const event = createMockEvent({
            method: 'PUT',
            path: `/api/storage/fs/upload?token=${encodeURIComponent(token)}`,
            headers: {
                'content-type': 'text/plain',
            },
            body: payload,
        });

        await expect(uploadHandler(event)).rejects.toMatchObject({
            statusCode: 403,
            statusMessage: 'Invalid token subject',
        });
    });

    it.each(['web request bytes', ''])('streams an H3 Web upload with body "%s"', async value => {
        const payload = Buffer.from(value);
        const hash = makeSha256Hash(payload);
        const token = signFsToken({
            op: 'upload', workspace_id: 'ws1', user_id: 'user-1', hash, size_bytes: payload.length,
        }, 300);
        const app = createApp();
        app.use(uploadHandler);
        const url = `http://localhost/api/storage/fs/upload?token=${encodeURIComponent(token)}`;
        const response = await toWebHandler(app)(new Request(url, { method: 'PUT', body: value || null }));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true, storage_id: `ws1:${hash}` });
        expect(await readFile(resolveFsObjectPath(storageRoot, 'ws1', hash))).toEqual(payload);
    });

    it('accepts a zero-byte upload when the hash matches the empty body', async () => {
        const payload = Buffer.alloc(0);
        const hash = makeSha256Hash(payload);
        const token = signFsToken(
            {
                op: 'upload',
                workspace_id: 'ws1',
                user_id: 'user-1',
                hash,
                size_bytes: 0,
                mime_type: 'application/octet-stream',
            },
            300,
        );

        await expect(uploadHandler(createMockEvent({
            method: 'PUT',
            path: `/api/storage/fs/upload?token=${encodeURIComponent(token)}`,
            headers: { 'content-type': 'application/octet-stream' },
            body: payload,
        }))).resolves.toEqual({
            ok: true,
            storage_id: `ws1:${hash}`,
        });
        await expect(readFile(resolveFsObjectPath(storageRoot, 'ws1', hash))).resolves.toEqual(payload);
    });

    it('consumes a quota reservation before publishing uploaded bytes and preserves commit', async () => {
        const payload = Buffer.from('quota-backed upload');
        const hash = makeSha256Hash(payload);
        const workspaceId = 'ws1';
        const objectPath = resolveFsObjectPath(storageRoot, workspaceId, hash);
        const reserveUploadIntent = vi.fn().mockResolvedValue(undefined);
        const consumeUploadIntent = vi.fn(async () => {
            if (consumeUploadIntent.mock.calls.length === 1) {
                await expect(readFile(objectPath)).rejects.toMatchObject({ code: 'ENOENT' });
            }
        });
        getActiveSyncGatewayAdapterMock.mockReturnValue({ reserveUploadIntent, consumeUploadIntent });
        const adapter = new FsStorageGatewayAdapter();
        const presigned = await adapter.presignUpload({} as H3Event, {
            workspaceId, hash, sizeBytes: payload.length, mimeType: 'text/plain', workspaceQuotaBytes: 1024,
        });

        await expect(uploadHandler(createMockEvent({
            method: 'PUT', path: presigned.url, headers: { 'content-type': 'text/plain' }, body: payload,
        }))).resolves.toEqual({ ok: true, storage_id: presigned.storageId });
        expect(consumeUploadIntent).toHaveBeenCalledWith(expect.anything(), {
            intentId: presigned.intentId, workspaceId, hash, mimeType: 'text/plain',
            sizeBytes: payload.length, storageId: presigned.storageId,
        });
        await expect(readFile(objectPath)).resolves.toEqual(payload);
        await expect(adapter.presignDownload({} as H3Event, { workspaceId, hash }))
            .rejects.toMatchObject({ statusCode: 404 });

        await adapter.commit({} as H3Event, {
            workspace_id: workspaceId, hash, intent_id: presigned.intentId,
            storage_id: presigned.storageId, size_bytes: payload.length, mime_type: 'text/plain',
        });
        expect(consumeUploadIntent).toHaveBeenCalledTimes(2);
        await expect(adapter.presignDownload({} as H3Event, { workspaceId, hash }))
            .resolves.toMatchObject({ storageId: presigned.storageId });
    });

    it.each(['commit', 'retry', 'restart'] as const)('recovers retained bytes after failed publication by %s', async recovery => {
        const payload = Buffer.from('charged but not published');
        const hash = makeSha256Hash(payload);
        const target = resolveFsObjectPath(storageRoot, 'ws1', hash);
        const pending = `${target}.tmp-publication`;
        // Simulate a filesystem failure after the ledger has accepted this upload.
        const consumeUploadIntent = vi.fn().mockResolvedValue(undefined).mockImplementationOnce(() => mkdir(target));
        getActiveSyncGatewayAdapterMock.mockReturnValue({ reserveUploadIntent: vi.fn(), consumeUploadIntent });
        const reserve = () => new FsStorageGatewayAdapter().presignUpload({} as H3Event, {
            workspaceId: 'ws1', hash, sizeBytes: payload.length, mimeType: 'text/plain', workspaceQuotaBytes: 1024,
        });
        const upload = (path: string) => uploadHandler(createMockEvent({
            method: 'PUT', path, headers: { 'content-type': 'text/plain' }, body: payload,
        }));
        let ticket = await reserve();
        await expect(upload(ticket.url)).rejects.toMatchObject({ statusCode: 500 });
        await rmdir(target);
        await expect(readdir(dirname(target))).resolves.toEqual([hash.replace(':', '_') + '.tmp-publication']);
        const [name] = await readdir(pending);
        await expect(readFile(join(pending, name!))).resolves.toEqual(payload);
        const reopened = new FsStorageGatewayAdapter();
        await expect(reopened.presignDownload({} as H3Event, { workspaceId: 'ws1', hash }))
            .rejects.toMatchObject({ statusCode: 404 });
        if (recovery === 'restart') {
            // A crash can leave the old worker's claim alongside its expired stage.
            await writeFile(`${target}.tmp-claim-${ticket.intentId}`, '');
            vi.useFakeTimers({ toFake: ['Date'] });
            try {
                vi.setSystemTime(ticket.expiresAt! + 1000);
                ticket = await reserve();
                await expect(upload(ticket.url)).resolves.toMatchObject({ ok: true });
            } finally { vi.useRealTimers(); }
        } else if (recovery === 'retry') {
            consumeUploadIntent.mockRejectedValueOnce({ statusCode: 503 });
            await expect(upload(ticket.url)).rejects.toMatchObject({ statusCode: 503 });
            await expect(readdir(pending)).resolves.toEqual([name]);
            await expect(upload(ticket.url)).resolves.toMatchObject({ ok: true });
        }
        await reopened.commit({} as H3Event, {
            workspace_id: 'ws1', hash, intent_id: ticket.intentId, storage_id: ticket.storageId,
            size_bytes: payload.length, mime_type: 'text/plain',
        });
        await expect(readFile(target)).resolves.toEqual(payload);
        await expect(stat(pending)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(reopened.presignDownload({} as H3Event, { workspaceId: 'ws1', hash }))
            .resolves.toMatchObject({ storageId: ticket.storageId });
    });

    it('keeps a competing intent from adopting a live pending upload', async () => {
        const payload = Buffer.from('one publication');
        const hash = makeSha256Hash(payload);
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const consumeUploadIntent = vi.fn(async () => {
            entered.resolve();
            await resume.promise;
        });
        getActiveSyncGatewayAdapterMock.mockReturnValue({ reserveUploadIntent: vi.fn(), consumeUploadIntent });
        const upload = async () => {
            const { url } = await new FsStorageGatewayAdapter().presignUpload({} as H3Event, {
                workspaceId: 'ws1', hash, sizeBytes: payload.length, mimeType: 'text/plain',
            });
            return uploadHandler(createMockEvent({ method: 'PUT', path: url, headers: { 'content-type': 'text/plain' }, body: payload }));
        };
        const first = upload();
        await entered.promise;
        try {
            await expect(upload()).rejects.toMatchObject({ statusCode: 409 });
            expect(consumeUploadIntent).toHaveBeenCalledTimes(1);
        } finally {
            resume.resolve();
            await first;
        }
        await expect(readFile(resolveFsObjectPath(storageRoot, 'ws1', hash))).resolves.toEqual(payload);
    });

    it('rejects unsupported legacy links before charging and still supports SHA-256 on the same volume', async () => {
        const payload = Buffer.from('rename-only volume');
        const consumeUploadIntent = vi.fn().mockResolvedValue(undefined);
        getActiveSyncGatewayAdapterMock.mockReturnValue({ reserveUploadIntent: vi.fn(), consumeUploadIntent });
        const upload = async (hash: string) => {
            const { url } = await new FsStorageGatewayAdapter().presignUpload({} as H3Event, {
                workspaceId: 'ws1', hash, sizeBytes: payload.length, mimeType: 'text/plain',
            });
            return uploadHandler(createMockEvent({ method: 'PUT', path: url, headers: { 'content-type': 'text/plain' }, body: payload }));
        };
        vi.mocked(link).mockRejectedValue(Object.assign(new Error('Unsupported'), { code: 'ENOTSUP' }));
        try {
            await expect(upload('md5:' + createHash('md5').update(payload).digest('hex'))).rejects.toMatchObject({ statusCode: 500 });
            expect(consumeUploadIntent).not.toHaveBeenCalled();
            await expect(upload(makeSha256Hash(payload))).resolves.toMatchObject({ ok: true });
            expect(consumeUploadIntent).toHaveBeenCalledTimes(1);
        } finally { vi.mocked(link).mockReset(); }
    });

    it('only removes the expired transfer while another intent commits the same hash', async () => {
        const payload = Buffer.from('shared original');
        const hash = makeSha256Hash(payload);
        const workspaceId = 'ws1';
        const target = resolveFsObjectPath(storageRoot, workspaceId, hash);
        const consumeUploadIntent = vi.fn().mockResolvedValue(undefined);
        getActiveSyncGatewayAdapterMock.mockReturnValue({
            reserveUploadIntent: vi.fn().mockResolvedValue(undefined), consumeUploadIntent,
        });
        const adapter = new FsStorageGatewayAdapter();
        const reserve = () => adapter.presignUpload({} as H3Event, {
            workspaceId, hash, sizeBytes: payload.length, mimeType: 'text/plain', workspaceQuotaBytes: 1024,
        });
        const upload = (path: string) => uploadHandler(createMockEvent({
            method: 'PUT', path, headers: { 'content-type': 'text/plain' }, body: payload,
        }));
        const live = await reserve();
        const expired = await reserve();
        await upload(live.url);

        // Reopen after publication without relying on any in-memory intent state.
        const reopened = new FsStorageGatewayAdapter();
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        consumeUploadIntent.mockImplementationOnce(() => {
            entered.resolve();
            return resume.promise;
        });
        const commit = reopened.commit({} as H3Event, {
            workspace_id: workspaceId, hash, intent_id: live.intentId, storage_id: live.storageId,
            size_bytes: payload.length, mime_type: 'text/plain',
        });
        await entered.promise;
        try {
            consumeUploadIntent.mockRejectedValueOnce({ statusCode: 409 });
            await expect(upload(expired.url)).rejects.toMatchObject({ statusCode: 409 });
            await expect(readFile(target)).resolves.toEqual(payload);
        } finally {
            resume.resolve();
            await commit;
        }
        consumeUploadIntent.mockRejectedValueOnce({ statusCode: 409 });
        await expect(upload(expired.url)).rejects.toMatchObject({ statusCode: 409 });
        await expect(readFile(target)).resolves.toEqual(payload);
        await expect(reopened.presignDownload({} as H3Event, { workspaceId, hash }))
            .resolves.toMatchObject({ storageId: live.storageId });
    });

    it('removes verified bytes when quota reservation consumption fails', async () => {
        const payload = Buffer.from('expired reservation');
        const hash = makeSha256Hash(payload);
        const workspaceId = 'ws1';
        const objectPath = resolveFsObjectPath(storageRoot, workspaceId, hash);
        const consumeUploadIntent = vi.fn().mockRejectedValue({
            statusCode: 409, statusMessage: 'Upload intent expired',
        });
        getActiveSyncGatewayAdapterMock.mockReturnValue({
            reserveUploadIntent: vi.fn().mockResolvedValue(undefined), consumeUploadIntent,
        });
        const presigned = await new FsStorageGatewayAdapter().presignUpload({} as H3Event, {
            workspaceId, hash, sizeBytes: payload.length, mimeType: 'text/plain', workspaceQuotaBytes: 1024,
        });

        await expect(uploadHandler(createMockEvent({
            method: 'PUT', path: presigned.url, headers: { 'content-type': 'text/plain' }, body: payload,
        }))).rejects.toMatchObject({ statusCode: 409 });
        await expect(readFile(objectPath)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(readdir(dirname(objectPath))).resolves.toEqual([]);
    });

    it('rejects an upload token without an intent when the provider supports reservations', async () => {
        const payload = Buffer.from('stale upload token');
        const hash = makeSha256Hash(payload);
        const objectPath = resolveFsObjectPath(storageRoot, 'ws1', hash);
        const consumeUploadIntent = vi.fn();
        getActiveSyncGatewayAdapterMock.mockReturnValue({
            reserveUploadIntent: vi.fn(), consumeUploadIntent,
        });
        const token = signFsToken({
            op: 'upload', workspace_id: 'ws1', user_id: 'user-1',
            hash, size_bytes: payload.length, mime_type: 'text/plain',
        }, 300);

        await expect(uploadHandler(createMockEvent({
            method: 'PUT', path: `/api/storage/fs/upload?token=${encodeURIComponent(token)}`,
            headers: { 'content-type': 'text/plain' }, body: payload,
        }))).rejects.toMatchObject({ statusCode: 503, statusMessage: 'Upload intent claim required' });
        expect(consumeUploadIntent).not.toHaveBeenCalled();
        await expect(readFile(objectPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('downloads a file when the filename limit falls inside an emoji', async () => {
        const payload = Buffer.from('unicode filename');
        const hash = makeSha256Hash(payload);
        const objectPath = resolveFsObjectPath(storageRoot, 'ws1', hash);
        await mkdir(dirname(objectPath), { recursive: true });
        await writeFile(objectPath, payload);
        const adapter = new FsStorageGatewayAdapter();
        await adapter.commit({} as H3Event, { workspace_id: 'ws1', hash });
        const prefix = 'a'.repeat(179);
        const { url } = await adapter.presignDownload({} as H3Event, {
            workspaceId: 'ws1', hash, filename: prefix + '📁.txt',
        });
        const app = createApp();
        app.use(downloadHandler);
        const response = await toWebHandler(app)(new Request('http://localhost' + url));
        expect(response.status).toBe(200);
        expect(response.headers.get('content-disposition')).toBe(`attachment; filename*=UTF-8''${prefix}`);
        expect(await response.text()).toBe(payload.toString());
    });

    it('streams download with content-type header', async () => {
        const payload = Buffer.from('download me');
        const hash = makeSha256Hash(payload);
        const objectPath = resolveFsObjectPath(storageRoot, 'ws1', hash);
        await mkdir(dirname(objectPath), { recursive: true });
        await writeFile(objectPath, payload);

        const token = signFsToken(
            {
                op: 'download',
                workspace_id: 'ws1',
                user_id: 'user-1',
                hash,
                mime_type: 'text/plain',
            },
            300,
        );

        const event = createMockEvent({
            method: 'GET',
            path: `/api/storage/fs/download?token=${encodeURIComponent(token)}`,
        });

        await downloadHandler(event);
        const stream = (event as unknown as { node: { res: { _data: NodeJS.ReadableStream } } }).node.res._data;
        await expect(readNodeStream(stream)).resolves.toEqual(payload);
        const responseHeaders = (event as unknown as { node: { res: { getHeader(name: string): string | string[] | undefined } } }).node.res;
        expect(responseHeaders.getHeader('content-type')).toBe('application/octet-stream');
        expect(responseHeaders.getHeader('content-disposition')).toBe("attachment; filename*=UTF-8''download");
        expect(responseHeaders.getHeader('x-content-type-options')).toBe('nosniff');
    });

    it('serves authenticated byte ranges and restarts when the validator changes', async () => {
        const payload = Buffer.from('0123456789');
        const hash = makeSha256Hash(payload);
        const objectPath = resolveFsObjectPath(storageRoot, 'ws1', hash);
        await mkdir(dirname(objectPath), { recursive: true });
        await writeFile(objectPath, payload);
        const token = signFsToken({ op: 'download', workspace_id: 'ws1', user_id: 'user-1', hash }, 300);
        const request = (headers: Record<string, string> = {}) => createMockEvent({
            method: 'GET', path: `/api/storage/fs/download?token=${encodeURIComponent(token)}`, headers,
        });
        const full = request();
        await downloadHandler(full);
        const fullRes = full.node.res as unknown as { _data: NodeJS.ReadableStream; getHeader(name: string): string; statusCode: number };
        expect(await readNodeStream(fullRes._data)).toEqual(payload);
        expect(fullRes.getHeader('content-length')).toBe(10);
        const etag = fullRes.getHeader('etag');
        expect(etag).toMatch(/^"[^" ]+"$/);
        const partial = request({ range: 'bytes=3-6', 'if-range': etag });
        await downloadHandler(partial);
        const partialRes = partial.node.res as unknown as typeof fullRes;
        expect(partialRes.statusCode).toBe(206);
        expect(partialRes.getHeader('content-range')).toBe('bytes 3-6/10');
        expect(partialRes.getHeader('content-length')).toBe(4);
        expect(partialRes.getHeader('cache-control')).toBe('private, no-store');
        expect(await readNodeStream(partialRes._data)).toEqual(Buffer.from('3456'));
        const suffix = request({ range: 'bytes=-3' });
        await downloadHandler(suffix);
        const suffixRes = suffix.node.res as unknown as typeof fullRes;
        expect(suffixRes.statusCode).toBe(206);
        expect(suffixRes.getHeader('content-range')).toBe('bytes 7-9/10');
        expect(await readNodeStream(suffixRes._data)).toEqual(Buffer.from('789'));
        const restart = request({ range: 'bytes=3-', 'if-range': '"different"' });
        await downloadHandler(restart);
        const restartRes = restart.node.res as unknown as typeof fullRes;
        expect(await readNodeStream(restartRes._data)).toEqual(payload);
        const invalid = request({ range: 'bytes=99-' });
        await expect(downloadHandler(invalid)).rejects.toMatchObject({ statusCode: 416 });
        expect((invalid.node.res as unknown as typeof fullRes).getHeader('content-range')).toBe('bytes */10');
        requireCanMock.mockImplementationOnce(() => { throw Object.assign(new Error('Forbidden'), { statusCode: 403 }); });
        await expect(downloadHandler(request({ range: 'bytes=3-', 'if-range': etag }))).rejects.toMatchObject({ statusCode: 403 });
        await writeFile(objectPath, Buffer.from('abcdefghij'));
        const changed = request({ range: 'bytes=3-', 'if-range': etag });
        await downloadHandler(changed);
        const changedRes = changed.node.res as unknown as typeof fullRes;
        expect(changedRes.getHeader('etag')).not.toBe(etag);
        expect(await readNodeStream(changedRes._data)).toEqual(Buffer.from('abcdefghij'));
    });

    it('closes the file when a backpressured Node download disconnects', async () => {
        const payload = Buffer.alloc(256 * 1024, 'x');
        const hash = makeSha256Hash(payload);
        const objectPath = resolveFsObjectPath(storageRoot, 'ws1', hash);
        await mkdir(dirname(objectPath), { recursive: true });
        await writeFile(objectPath, payload);
        const token = signFsToken({ op: 'download', workspace_id: 'ws1', user_id: 'user-1', hash }, 300);
        const event = createMockEvent({ method: 'GET', path: `/api/storage/fs/download?token=${token}` });
        // Exercise H3's socket path with a destination that stops accepting data.
        const response = Object.assign(new PassThrough({ highWaterMark: 1 }), event.node.res, { socket: {} });
        event.node.res = response;
        const started = once(response, 'readable');
        const transfer = Promise.resolve(downloadHandler(event)).catch(error => error);
        await started;
        const file = (response as unknown as { _data: Readable })._data;
        try {
            expect(file.readableEnded).toBe(false);
            response.destroy();
            await expect.poll(() => file.closed).toBe(true);
            expect(await transfer).toMatchObject({ statusCode: 499 });
        } finally {
            file.destroy();
        }
    });

    it('delivers 206 and 416 responses through the HTTP adapter', async () => {
        const payload = Buffer.from('0123456789');
        const hash = makeSha256Hash(payload);
        const objectPath = resolveFsObjectPath(storageRoot, 'ws1', hash);
        await mkdir(dirname(objectPath), { recursive: true });
        await writeFile(objectPath, payload);
        const token = signFsToken({ op: 'download', workspace_id: 'ws1', user_id: 'user-1', hash }, 300);
        const app = createApp();
        app.use(downloadHandler);
        const request = toWebHandler(app);
        const url = `http://localhost/api/storage/fs/download?token=${encodeURIComponent(token)}`;
        const reversed = await request(new Request(url, { headers: { range: 'bytes=7-3' } }));
        expect(reversed.status).toBe(200);
        expect(reversed.headers.has('content-range')).toBe(false);
        expect(reversed.headers.get('content-length')).toBe('10');
        expect(await reversed.text()).toBe('0123456789');
        const partial = await request(new Request(url, { headers: { range: 'bytes=2-4' } }));
        expect(partial.status).toBe(206);
        expect(partial.headers.get('content-range')).toBe('bytes 2-4/10');
        expect(await partial.text()).toBe('234');
        const invalid = await request(new Request(url, { headers: { range: 'bytes=99-' } }));
        expect(invalid.status).toBe(416);
        expect(invalid.headers.get('content-range')).toBe('bytes */10');
        expect(invalid.headers.get('content-length')).not.toBe('10');
    });

    it('releases an unread H3 Web download when the response body is cancelled', async () => {
        const payload = Buffer.from('unread');
        const hash = makeSha256Hash(payload);
        const path = resolveFsObjectPath(storageRoot, 'ws1', hash);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, payload);
        const token = signFsToken({ op: 'download', workspace_id: 'ws1', user_id: 'user-1', hash }, 300);
        const app = createApp();
        app.use(downloadHandler);
        const fsPaths = await import('../server/storage/fs-paths');
        const file = await fsPaths.openFsObjectForDownload(storageRoot, path);
        const open = vi.spyOn(fsPaths, 'openFsObjectForDownload').mockResolvedValueOnce(file);
        try {
            const response = await toWebHandler(app)(new Request(`http://localhost/api/storage/fs/download?token=${token}`));
            expect(response.status).toBe(200);
            await response.body!.cancel();
            await expect.poll(() => file.fd).toBe(-1);
        } finally {
            open.mockRestore();
            await file.close();
        }
    });

    it('rejects download for token subject mismatch', async () => {
        const payload = Buffer.from('download mismatch');
        const hash = makeSha256Hash(payload);
        const objectPath = resolveFsObjectPath(storageRoot, 'ws1', hash);
        await mkdir(dirname(objectPath), { recursive: true });
        await writeFile(objectPath, payload);

        const token = signFsToken(
            {
                op: 'download',
                workspace_id: 'ws1',
                user_id: 'different-user',
                hash,
                mime_type: 'text/plain',
            },
            300,
        );

        const event = createMockEvent({
            method: 'GET',
            path: `/api/storage/fs/download?token=${encodeURIComponent(token)}`,
        });

        await expect(downloadHandler(event)).rejects.toMatchObject({
            statusCode: 403,
            statusMessage: 'Invalid token subject',
        });
    });

    it('rejects a signed download when the object is an escaping symlink', async () => {
        const payload = Buffer.from('outside-secret');
        const hash = makeSha256Hash(payload);
        const objectPath = resolveFsObjectPath(storageRoot, 'ws1', hash);
        const outsideRoot = await mkdtemp(join(tmpdir(), 'or3-fs-endpoint-outside-'));
        const outsidePath = join(outsideRoot, 'secret.txt');
        await mkdir(dirname(objectPath), { recursive: true });
        await writeFile(outsidePath, payload);
        await symlink(outsidePath, objectPath);

        const token = signFsToken(
            {
                op: 'download',
                workspace_id: 'ws1',
                user_id: 'user-1',
                hash,
                mime_type: 'text/plain',
            },
            300,
        );
        const event = createMockEvent({
            method: 'GET',
            path: `/api/storage/fs/download?token=${encodeURIComponent(token)}`,
        });

        try {
            await expect(downloadHandler(event)).rejects.toMatchObject({
                statusCode: 404,
                statusMessage: 'File not found',
            });
        } finally {
            await rm(outsideRoot, { recursive: true, force: true });
        }
    });

    it('runs upload -> integrity -> download and reports destructive GC disabled', async () => {
        const payload = Buffer.from('roundtrip + gc');
        const hash = makeSha256Hash(payload);
        const workspaceId = 'ws1';
        const adapter = new FsStorageGatewayAdapter();
        const staleTime = new Date(Date.now() - 2 * 24 * 3600 * 1000);

        const uploadToken = signFsToken(
            {
                op: 'upload',
                workspace_id: workspaceId,
                user_id: 'user-1',
                hash,
                size_bytes: payload.length,
                mime_type: 'text/plain',
            },
            300,
        );
        await expect(
            uploadHandler(
                createMockEvent({
                    method: 'PUT',
                    path: `/api/storage/fs/upload?token=${encodeURIComponent(uploadToken)}`,
                    headers: { 'content-type': 'text/plain' },
                    body: payload,
                }),
            ),
        ).resolves.toEqual({ ok: true, storage_id: `${workspaceId}:${hash}` });

        await expect(adapter.readChatAttachment({} as H3Event, { workspaceId, hash, storageId: `${workspaceId}:${hash}` }))
            .rejects.toMatchObject({ statusCode: 404 });
        await adapter.commit({} as H3Event, {
            workspace_id: workspaceId,
            hash,
        });

        const chatOriginal = await adapter.readChatAttachment({} as H3Event, { workspaceId, hash, storageId: `${workspaceId}:${hash}` });
        expect(Buffer.from(await chatOriginal.arrayBuffer())).toEqual(payload);
        await expect(adapter.readChatAttachment({} as H3Event, { workspaceId, hash, storageId: `other:${hash}` }))
            .rejects.toMatchObject({ statusCode: 404 });

        const downloadToken = signFsToken(
            {
                op: 'download',
                workspace_id: workspaceId,
                user_id: 'user-1',
                hash,
                mime_type: 'text/plain',
            },
            300,
        );
        const downloadEvent = createMockEvent({
            method: 'GET',
            path: `/api/storage/fs/download?token=${encodeURIComponent(downloadToken)}`,
        });
        await downloadHandler(downloadEvent);
        const stream = (downloadEvent as unknown as { node: { res: { _data: NodeJS.ReadableStream } } }).node.res._data;
        await expect(readNodeStream(stream)).resolves.toEqual(payload);

        const objectPath = resolveFsObjectPath(storageRoot, workspaceId, hash);
        const metadataPath = `${objectPath}.meta.json`;
        const { utimesSync } = await import('node:fs');
        utimesSync(objectPath, staleTime, staleTime);
        utimesSync(metadataPath, staleTime, staleTime);

        getActiveSyncGatewayAdapterMock.mockClear().mockReturnValueOnce({
            pull: vi.fn().mockResolvedValue({
                changes: [
                    {
                        tableName: 'file_meta',
                        pk: hash,
                        op: 'delete',
                        payload: undefined,
                    },
                ],
                nextCursor: 1,
                hasMore: false,
            }),
        });

        await expect(
            adapter.gc({} as H3Event, {
                workspace_id: workspaceId,
                retention_seconds: 3600,
            }),
        ).resolves.toEqual({
            deleted_count: 0,
            status: 'disabled',
            reason: 'deletion_coordination_required',
        });
        await expect(readFile(objectPath)).resolves.toEqual(payload);
        await expect(readFile(metadataPath)).resolves.toBeTruthy();
        expect(getActiveSyncGatewayAdapterMock).not.toHaveBeenCalled();
    });
});
