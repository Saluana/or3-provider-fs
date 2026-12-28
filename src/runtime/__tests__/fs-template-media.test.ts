import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { FsStorageGatewayAdapter } from '../server/storage/fs-storage-gateway-adapter';

vi.mock('node:fs/promises', async importOriginal => {
    const fs = await importOriginal<typeof import('node:fs/promises')>();
    return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

it('cleans up a partial template image when the disk fills during put', async () => {
    const root = await mkdtemp(join(tmpdir(), 'or3-template-media-'));
    vi.stubEnv('OR3_STORAGE_FS_ROOT', root);
    try {
        const media = new FsStorageGatewayAdapter().templateMedia;
        const original = await media.put(Buffer.from('original'));
        const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
        vi.mocked(writeFile).mockImplementationOnce(async (file, _data, options) => {
            await fs.writeFile(file, 'partial', options);
            throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
        });
        await expect(media.put(Buffer.from('partial image'))).rejects.toMatchObject({ code: 'ENOSPC' });
        expect(await readdir(join(root, 'template-media'))).toEqual([original]);
        expect(await media.read(original)).toEqual(Buffer.from('original'));
    } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
    }
});
