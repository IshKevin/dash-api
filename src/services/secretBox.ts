/**
 * Write-only secrets (camera/NVR stream URLs and credentials, pilot licence
 * references, worker national IDs): AES-256-GCM with MEDIA_CREDENTIALS_KEY (base64, 32 bytes).
 * Stored as "v1:" + base64(iv[12] | tag[16] | ciphertext). Never returned by
 * any GET; DTOs expose only has_* flags.
 *
 * Without MEDIA_CREDENTIALS_KEY a key is derived from JWT_SECRET (dev
 * fallback, logged once). Set the real key before storing sensitive values:
 * values written with the fallback key cannot be read after it changes.
 */
import crypto from 'crypto';
import { env } from '../config/environment';
import logger from '../config/logger';

let cached: Buffer | null = null;

function key(): Buffer {
  if (cached) return cached;
  const raw = env.MEDIA_CREDENTIALS_KEY;
  if (raw) {
    const k = Buffer.from(raw, 'base64');
    if (k.length !== 32) throw new Error('MEDIA_CREDENTIALS_KEY must be base64 of exactly 32 bytes (openssl rand -base64 32)');
    cached = k;
  } else {
    logger.warn('MEDIA_CREDENTIALS_KEY is not set: restricted secrets are encrypted with a key derived from JWT_SECRET (development only)');
    cached = crypto.createHash('sha256').update(`media-credentials-v1:${env.JWT_SECRET}`).digest();
  }
  return cached;
}

export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')}`;
}

/** Plaintext, or null when the value is absent or cannot be decrypted with the current key. */
export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored || !stored.startsWith('v1:')) return null;
  try {
    const buf = Buffer.from(stored.slice(3), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
