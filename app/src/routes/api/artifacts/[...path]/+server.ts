import { open } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { Readable } from 'node:stream';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { MAX_ARTIFACT_BYTES, resolveArtifactPath } from '$lib/server/artifacts';

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.zip': 'application/zip'
};

export const GET: RequestHandler = async ({ params, url }) => {
  const target = await resolveArtifactPath(params.path);
  if (!target) return json({ error: 'Invalid path' }, { status: 400 });
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(target, 'r');
    const info = await handle.stat();
    if (!info.isFile()) {
      await handle.close();
      return json({ error: 'Not a file' }, { status: 404 });
    }
    if (info.size > MAX_ARTIFACT_BYTES) {
      await handle.close();
      return json(
        { error: `Artifact too large (max ${MAX_ARTIFACT_BYTES} bytes)`, maxBytes: MAX_ARTIFACT_BYTES, size: info.size },
        { status: 413 }
      );
    }
    const filename = basename(target);
    const extension = extname(filename).toLowerCase();
    const mime = MIME[extension] ?? 'application/octet-stream';
    const activeContent = extension === '.html' || extension === '.svg';
    const disposition = !activeContent && url.searchParams.get('inline') === '1' ? 'inline' : 'attachment';
    const headers = {
      'content-type': mime,
      'content-length': String(info.size),
      'content-disposition': `${disposition}; filename="${filename.replace(/"/g, '')}"`,
      'content-security-policy': 'sandbox'
    };
    if (info.size === 0) {
      await handle.close();
      return new Response(new Uint8Array(0), { headers });
    }
    const stream = handle.createReadStream({ autoClose: true, end: info.size - 1 });
    handle = undefined;
    return new Response(Readable.toWeb(stream) as ReadableStream, { headers });
  } catch {
    await handle?.close().catch(() => {});
    return json({ error: 'Artifact not found' }, { status: 404 });
  }
};
