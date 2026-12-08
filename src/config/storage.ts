import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListPartsCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Readable } from 'stream';
import { env } from './environment';
import logger from './logger';

/**
 * S3-compatible object storage (SeaweedFS in our Docker stacks; any S3 API
 * works — MinIO, AWS S3, Cloudflare R2 — since only standard calls are used).
 *
 * Access model: the bucket itself is PRIVATE. Nothing relies on bucket
 * policies or anonymous S3 access (SeaweedFS does not support
 * PutBucketPolicy). Instead the API serves objects itself:
 *   - public/  → streamed without auth by GET /api/files/public/<key>
 *                (product/profile images — permanent, shareable URLs)
 *   - private/ → only streamed after an ownership check
 *                (contracts, notarized uploads, signatures — see documents.ts)
 */
export const STORAGE_BUCKET = env.S3_BUCKET;
export const PUBLIC_PREFIX = 'public';
export const PRIVATE_PREFIX = 'private';

export const s3Client = new S3Client({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  credentials: {
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
  },
  forcePathStyle: true,
});

/** Public URL for an object under public/, served through the API. */
export function getPublicUrl(key: string): string {
  const base = (env.PUBLIC_API_URL || `http://localhost:${env.PORT}`).replace(/\/+$/, '');
  return `${base}/api/files/${key}`;
}

export async function getObjectStream(
  key: string
): Promise<{ stream: Readable; contentType?: string; contentLength?: number; etag?: string }> {
  const result = await s3Client.send(new GetObjectCommand({ Bucket: STORAGE_BUCKET, Key: key }));
  return {
    stream: result.Body as Readable,
    contentType: result.ContentType,
    contentLength: result.ContentLength,
    etag: result.ETag,
  };
}

/** Kept for existing callers (documents/private files). */
export const getPrivateObjectStream = getObjectStream;

// IMPORTANT: SeaweedFS accepts a PUT into a bucket that does not exist yet
// (it returns 200) but the object is then unreadable (NoSuchBucket) — a silent
// data loss. So every write first makes sure the bucket exists. The check is
// cached after the first success; a failure clears the cache so it is retried.
let bucketReady: Promise<void> | null = null;

export function ensureBucketReady(): Promise<void> {
  if (!bucketReady) {
    bucketReady = ensureBucketExists().catch((err) => {
      bucketReady = null;
      throw err;
    });
  }
  return bucketReady;
}

export async function putObject(key: string, body: Buffer, contentType: string): Promise<void> {
  await ensureBucketReady();
  const upload = new Upload({
    client: s3Client,
    params: { Bucket: STORAGE_BUCKET, Key: key, Body: body, ContentType: contentType },
  });
  await upload.done();
}

export async function ensureBucketExists(): Promise<void> {
  try {
    await s3Client.send(new HeadBucketCommand({ Bucket: STORAGE_BUCKET }));
    return;
  } catch {
    // fall through and create
  }
  try {
    await s3Client.send(new CreateBucketCommand({ Bucket: STORAGE_BUCKET }));
    logger.info(`Created storage bucket: ${STORAGE_BUCKET}`);
  } catch (createError: any) {
    logger.error(`Failed to ensure storage bucket "${STORAGE_BUCKET}" exists: ${createError.message}`);
    throw createError;
  }
}

export async function checkStorageHealth(): Promise<boolean> {
  try {
    await s3Client.send(new HeadBucketCommand({ Bucket: STORAGE_BUCKET }));
    return true;
  } catch {
    return false;
  }
}

// ── Multipart uploads (resumable media, src/services/media.ts) ──────────────
// Each upload-session part is one S3 multipart part (same part number). A
// repeated part is uploaded again; completion names the ETag of the latest
// upload of each part (recorded in media_upload_part) after ListParts confirms
// S3 holds it. SeaweedFS implements the standard multipart calls.

export async function createMultipartUpload(key: string, contentType: string): Promise<string> {
  await ensureBucketReady();
  const r = await s3Client.send(new CreateMultipartUploadCommand({ Bucket: STORAGE_BUCKET, Key: key, ContentType: contentType }));
  if (!r.UploadId) throw new Error('Object storage returned no UploadId');
  return r.UploadId;
}

export async function uploadPart(key: string, uploadId: string, partNumber: number, body: Buffer): Promise<string> {
  const r = await s3Client.send(new UploadPartCommand({
    Bucket: STORAGE_BUCKET, Key: key, UploadId: uploadId, PartNumber: partNumber, Body: body, ContentLength: body.length,
  }));
  return r.ETag ?? '';
}

/**
 * Parts S3 holds for an upload, per part number. SeaweedFS keeps every upload
 * of a part number (one entry each) and composes by ETag, so a number can
 * list several entries; callers pick the ETag they last stored.
 */
export async function listParts(key: string, uploadId: string): Promise<Map<number, { etag: string; size: number }[]>> {
  const out = new Map<number, { etag: string; size: number }[]>();
  let marker: string | undefined;
  for (;;) {
    const r = await s3Client.send(new ListPartsCommand({ Bucket: STORAGE_BUCKET, Key: key, UploadId: uploadId, PartNumberMarker: marker }));
    for (const p of r.Parts ?? []) {
      if (p.PartNumber) out.set(p.PartNumber, [...(out.get(p.PartNumber) ?? []), { etag: p.ETag ?? '', size: Number(p.Size ?? 0) }]);
    }
    if (!r.IsTruncated || !r.NextPartNumberMarker) break;
    marker = String(r.NextPartNumberMarker);
  }
  return out;
}

export async function completeMultipartUpload(key: string, uploadId: string, parts: { PartNumber: number; ETag: string }[]): Promise<void> {
  await s3Client.send(new CompleteMultipartUploadCommand({ Bucket: STORAGE_BUCKET, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts } }));
}

export async function abortMultipartUpload(key: string, uploadId: string): Promise<void> {
  try {
    await s3Client.send(new AbortMultipartUploadCommand({ Bucket: STORAGE_BUCKET, Key: key, UploadId: uploadId }));
  } catch (error: any) {
    if (error?.name !== 'NoSuchUpload' && error?.$metadata?.httpStatusCode !== 404) throw error;
  }
}

export async function headObject(key: string): Promise<{ size: number; contentType?: string } | null> {
  try {
    const r = await s3Client.send(new HeadObjectCommand({ Bucket: STORAGE_BUCKET, Key: key }));
    return { size: Number(r.ContentLength ?? 0), contentType: r.ContentType };
  } catch (error: any) {
    if (error?.name === 'NotFound' || error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

/** Stream an object, optionally a byte range ("bytes=a-b"). */
export async function getObjectRangeStream(key: string, range?: string): Promise<Readable> {
  const r = await s3Client.send(new GetObjectCommand({ Bucket: STORAGE_BUCKET, Key: key, Range: range }));
  return r.Body as Readable;
}

export async function deleteObject(key: string): Promise<void> {
  try {
    await s3Client.send(new DeleteObjectCommand({ Bucket: STORAGE_BUCKET, Key: key }));
  } catch (error: any) {
    if (error?.$metadata?.httpStatusCode !== 404) throw error;
  }
}
