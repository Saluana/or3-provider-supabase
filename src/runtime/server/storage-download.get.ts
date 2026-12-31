import { eventHandler, setResponseHeaders } from 'h3';
import { resolveDownloadPolicy } from '~~/server/utils/storage/download-policy';
import { openGrant, readLive } from './storage';

export default eventHandler(async event => {
    const { grant, recheck } = await openGrant(event, 'download');
    const { bytes, live } = await readLive(event, grant, recheck);
    const { mimeType, disposition, filename } = resolveDownloadPolicy({
        fileKind: live.fileKind, mimeType: live.mimeType, filename: live.name,
        requestedDisposition: grant.disposition === 'attachment' ? 'attachment' : 'inline',
    });
    const encoded = encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
    setResponseHeaders(event, {
        'content-type': mimeType,
        'content-disposition': `${disposition}; filename*=UTF-8''${encoded}`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
    });
    return bytes;
});
