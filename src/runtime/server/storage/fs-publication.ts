import { createHash } from 'node:crypto';
import { link, lstat, mkdir, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { createError } from 'h3';
import { createFsHashDigestVerifier, requireFsHash } from './fs-hash';
import { openFsObjectForDownload } from './fs-paths';

const pendingPath = (target: string) => `${target}.tmp-publication`;

async function fingerprint(root: string, path: string, hash?: string) {
    const file = await openFsObjectForDownload(root, path);
    try {
        const digest = createHash('sha256');
        const verifier = hash && requireFsHash(hash).algorithm === 'md5' ? createFsHashDigestVerifier(hash) : undefined;
        for await (const chunk of file.createReadStream({ autoClose: false })) {
            digest.update(chunk);
            verifier?.update(chunk);
        }
        const sha256 = digest.digest('hex');
        if (hash && !(verifier ? verifier.finalize() : requireFsHash(hash).hex === sha256)) {
            throw createError({ statusCode: 409, statusMessage: 'Staged upload checksum mismatch' });
        }
        return sha256;
    } finally {
        await file.close();
    }
}

function differentContent(): never {
    throw createError({ statusCode: 409, statusMessage: 'Object already exists with different content' });
}

/** Legacy objects are create-only. A matching retry may reuse the existing bytes. */
export async function publishObject(root: string, source: string, target: string, legacySha256?: string) {
    if (!legacySha256) return rename(source, target);
    try {
        await link(source, target);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (await fingerprint(root, target) !== legacySha256) differentContent();
    }
    await unlink(source);
}

/** A nonempty directory is installed atomically and never replaced. Its one
 * entry names the transfer, so cleanup by a delayed worker cannot remove a
 * successor's bytes. The normal claim protects live uploads. A fresh request
 * can recover the stage after a crash once the signed transfer expires. */
async function recoverableStage(target: string, ownedIntent?: string) {
    const pending = pendingPath(target);
    if (!(await lstat(pending)).isDirectory()) throw new Error('Invalid publication directory');
    const [name, extra] = await readdir(pending);
    const match = name?.match(/^([0-9a-f-]{36})\.(\d+)$/i);
    if (!match || extra) throw new Error('Invalid publication record');
    if (match[1] !== ownedIntent && Number(match[2]) * 1000 > Date.now()) {
        const active = await lstat(`${target}.tmp-claim-${match[1]}`).catch(error => {
            if (error.code !== 'ENOENT') throw error;
        });
        if (active) throw createError({ statusCode: 409, statusMessage: 'Upload publication in progress' });
    }
    return `${pending}/${name}`;
}

async function promote(root: string, source: string, target: string, legacySha256?: string) {
    await publishObject(root, source, target, legacySha256);
    await rmdir(pendingPath(target)).catch(() => {});
}

export async function publishReservedObject(
    root: string, temp: string, target: string, sha256: string, legacy: boolean,
    intentId: string, expiresAt: number, consume: () => Promise<void>,
) {
    const current = await lstat(target).catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (current && !current.isFile()) throw new Error('Invalid upload target');
    if (current && legacy) {
        if (await fingerprint(root, target) !== sha256) differentContent();
        await consume();
        return;
    }

    const pending = pendingPath(target);
    const staging = `${temp}.stage`;
    const name = `${intentId}.${expiresAt}`;
    const source = `${pending}/${name}`;
    let created = false;
    await mkdir(staging, { mode: 0o700 });
    try {
        // Probe the legacy create-only operation before charging the intent.
        if (legacy) await link(temp, `${staging}/${name}`);
        else await rename(temp, `${staging}/${name}`);
        try {
            await rename(staging, pending);
            created = true;
        } catch (error) {
            if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
            const previous = await recoverableStage(target, intentId);
            if (await fingerprint(root, previous) !== sha256) differentContent();
            await rename(previous, source);
        }
    } finally {
        if (!created) {
            await unlink(`${staging}/${name}`).catch(() => {});
            await rmdir(staging).catch(() => {});
        }
    }
    try {
        await consume();
    } catch (error) {
        // A rejected retry must not discard a previously charged stage.
        if (created) {
            await unlink(source).catch(() => {});
            await rmdir(pending).catch(() => {});
        }
        throw error;
    }
    await promote(root, source, target, legacy ? sha256 : undefined);
}

/** A commit can finish a failed promotion after the original worker exits.
 * Revalidate the bytes and receipt before making them addressable. */
export async function pendingPublication(root: string, target: string, hash: string, size: number) {
    const source = await recoverableStage(target);
    const stat = await lstat(source);
    if (!stat.isFile() || stat.size !== size) throw new Error('Invalid pending upload');
    const sha256 = await fingerprint(root, source, hash);
    const legacy = requireFsHash(hash).algorithm === 'md5';
    return () => promote(root, source, target, legacy ? sha256 : undefined);
}
