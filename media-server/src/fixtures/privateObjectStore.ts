import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export async function listen(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let closed = false;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      if (closed) return;
      closed = true;
      const closing = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closing;
    },
  };
}

export async function startObjectStore(missingReadStatus = 404) {
  const files = new Map<string, { bytes: Buffer; version: string; offset?: string; checksum?: string }>();
  let publicRead = false;
  let enforceConditions = true;
  let interruptNextIndex = false;
  let interruptNextDelete = false;
  const server = await listen(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://storage').pathname;
    const previous = files.get(path);
    const signedDownload = new URL(req.url ?? '/', 'http://storage').searchParams.has('X-Amz-Signature');
    if (!req.headers.authorization && !publicRead && !signedDownload) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'DELETE' && req.headers.authorization) {
      if (interruptNextDelete) {
        interruptNextDelete = false;
        res.writeHead(503).end();
        return;
      }
      files.delete(path);
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'PUT') {
      if (!previous) {
        res.writeHead(missingReadStatus).end();
        return;
      }
      res.writeHead(200, {
        'Content-Length': previous.bytes.length,
        ETag: previous.version,
        ...(previous.offset && previous.checksum ? {
          'x-amz-meta-recording-offset': previous.offset,
          'x-amz-meta-recording-sha256': previous.checksum,
        } : {}),
      }).end(req.method === 'GET' ? previous.bytes : undefined);
      return;
    }
    const buffers: Buffer[] = [];
    for await (const bytes of req) buffers.push(Buffer.from(bytes));
    const data = Buffer.concat(buffers);
    // Conditions are checked after the body arrives, in the same logical write.
    const existing = files.get(path);
    if (enforceConditions && (
      (req.headers['if-none-match'] === '*' && existing) ||
      (req.headers['if-match'] && req.headers['if-match'] !== existing?.version)
    )) {
      res.writeHead(412).end();
      return;
    }
    if (interruptNextIndex && path.endsWith('/tracks.json') && existing) {
      interruptNextIndex = false;
      res.writeHead(500).end();
      return;
    }
    const offset = req.headers['x-amz-meta-recording-offset'];
    const checksum = req.headers['x-amz-meta-recording-sha256'];
    assert.equal(req.headers['x-amz-content-sha256'], sha256(data));
    if (checksum) {
      assert.equal(checksum, sha256(data));
      assert.match(String(req.headers.authorization), /x-amz-meta-recording-offset;x-amz-meta-recording-sha256,/);
    }
    const version = `"${sha256(data)}"`;
    files.set(path, { bytes: data, version,
      ...(typeof offset === 'string' && typeof checksum === 'string' ? { offset, checksum } : {}),
    });
    res.writeHead(200, { ETag: version }).end();
  });
  return {
    server, files,
    setPublic: () => { publicRead = true; },
    ignoreConditions: () => { enforceConditions = false; },
    interruptNextIndex: () => { interruptNextIndex = true; },
    interruptNextDelete: () => { interruptNextDelete = true; },
    env: {
      NODE_ENV: 'test', RECORDING_RECOVERY_ENABLED: 'true', RECORDING_STORAGE_ENDPOINT: server.url,
      RECORDING_STORAGE_BUCKET: 'media', RECORDING_STORAGE_ACCESS_KEY_ID: 'test-key',
      RECORDING_STORAGE_SECRET_ACCESS_KEY: 'test-secret',
    },
  };
}
