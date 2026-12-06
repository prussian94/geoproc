// User data uploads (platform extension, not part of OGC API - Processes): a signed-in user puts a file into the
// data bucket under a per-user prefix with a short-lived presigned PUT, then passes its s3:// URI as a process
// input. Workers already read the whole data bucket (job session policy, ADR-0003). Every route requires a
// gateway-verified identity; a request without one is rejected here as well (defence in depth).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { claimsOf } from './dru.js';

const s3 = new S3Client({});
const { DATA_BUCKET = '' } = process.env;
const INVALID = 'http://www.opengis.net/def/exceptions/ogcapi-processes-1/1.0/invalid-parameter-value';
const UNAUTHORIZED = 'urn:geoproc:exception:unauthorized';
const NOT_FOUND = 'urn:geoproc:exception:no-such-upload';
const MAX_BYTES = 5 * 1024 ** 3; // single presigned PUT limit
const SAMPLE_PREFIXES = ['dem/', 'ais/']; // staged sample data used as process defaults
const URL_TTL_S = 900;

export interface Upload {
  key: string;
  name: string;
  href: string;
  size: number;
  lastModified?: string;
}

/** uploads/<caller id>/ ; undefined without a verified identity. */
function ownerPrefix(req: FastifyRequest): string | undefined {
  const c = claimsOf(req);
  const id = (c['sub'] ?? c['client_id'] ?? '').replace(/[^A-Za-z0-9-]/g, '');
  return id ? `uploads/${id}/` : undefined;
}

function unauthorized(reply: FastifyReply) {
  return reply.code(401).send({ type: UNAUTHORIZED, detail: 'sign-in required' });
}

/** Keeps the file's own name readable; the 8-hex prefix makes keys unique. */
const displayName = (key: string, prefix: string) => key.slice(prefix.length).replace(/^[0-9a-f]{8}-/, '');

export function registerUploadRoutes(app: FastifyInstance): void {
  app.get('/uploads', async (req, reply) => {
    const prefix = ownerPrefix(req);
    if (!prefix) return unauthorized(reply);
    const uploads: Upload[] = [];
    let ContinuationToken: string | undefined;
    do {
      const r = await s3.send(new ListObjectsV2Command({ Bucket: DATA_BUCKET, Prefix: prefix, ContinuationToken }));
      for (const o of r.Contents ?? []) {
        if (!o.Key) continue;
        uploads.push({
          key: o.Key,
          name: displayName(o.Key, prefix),
          href: `s3://${DATA_BUCKET}/${o.Key}`,
          size: o.Size ?? 0,
          lastModified: o.LastModified?.toISOString(),
        });
      }
      ContinuationToken = r.NextContinuationToken;
    } while (ContinuationToken);
    uploads.sort((a, b) => (b.lastModified ?? '').localeCompare(a.lastModified ?? ''));
    return { uploads };
  });

  app.post<{ Body: { filename: string; contentType?: string; size?: number } }>(
    '/uploads',
    {
      schema: {
        body: {
          type: 'object',
          required: ['filename'],
          properties: {
            filename: { type: 'string', minLength: 1, maxLength: 200 },
            contentType: { type: 'string', maxLength: 100 },
            size: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (req, reply) => {
      const prefix = ownerPrefix(req);
      if (!prefix) return unauthorized(reply);
      const name = (req.body.filename.split(/[\\/]/).pop() ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
      if (!name) return reply.code(400).send({ type: INVALID, detail: 'filename has no usable characters' });
      if ((req.body.size ?? 0) > MAX_BYTES) {
        return reply.code(400).send({ type: INVALID, detail: `file larger than ${MAX_BYTES} bytes` });
      }
      const key = `${prefix}${randomUUID().slice(0, 8)}-${name}`;
      const contentType = req.body.contentType || 'application/octet-stream';
      const uploadUrl = await getSignedUrl(
        s3,
        new PutObjectCommand({ Bucket: DATA_BUCKET, Key: key, ContentType: contentType }),
        { expiresIn: URL_TTL_S },
      );
      return reply.code(201).send({
        key,
        name,
        href: `s3://${DATA_BUCKET}/${key}`,
        uploadUrl,
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        expiresIn: URL_TTL_S,
      });
    },
  );

  // Short-lived read URL for browser-side previews (COG overviews, Parquet footers via range requests).
  // Allowed: the caller's own uploads and the platform's sample datasets (process defaults).
  app.get<{ Querystring: { href?: string } }>('/datasets/url', async (req, reply) => {
    const prefix = ownerPrefix(req);
    if (!prefix) return unauthorized(reply);
    const href = req.query.href ?? '';
    const bucketPrefix = `s3://${DATA_BUCKET}/`;
    const key = href.startsWith(bucketPrefix) ? href.slice(bucketPrefix.length) : '';
    const allowed = key && !key.includes('..') && (key.startsWith(prefix) || SAMPLE_PREFIXES.some((p) => key.startsWith(p)));
    if (!allowed) return reply.code(404).send({ type: NOT_FOUND, detail: href });
    // Size lets range-reading clients skip a HEAD request (a presigned GET URL does not sign HEAD).
    let size: number | undefined;
    try {
      size = (await s3.send(new HeadObjectCommand({ Bucket: DATA_BUCKET, Key: key }))).ContentLength;
    } catch {
      return reply.code(404).send({ type: NOT_FOUND, detail: href });
    }
    const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket: DATA_BUCKET, Key: key }), { expiresIn: URL_TTL_S });
    return { url, size, expiresIn: URL_TTL_S };
  });

  app.delete<{ Querystring: { key?: string } }>('/uploads', async (req, reply) => {
    const prefix = ownerPrefix(req);
    if (!prefix) return unauthorized(reply);
    const key = req.query.key ?? '';
    // Only the caller's own prefix; '..' cannot escape an S3 key, but reject it to keep keys canonical.
    if (!key.startsWith(prefix) || key.includes('..')) return reply.code(404).send({ type: NOT_FOUND, detail: key });
    await s3.send(new DeleteObjectCommand({ Bucket: DATA_BUCKET, Key: key }));
    return reply.code(204).send();
  });
}
