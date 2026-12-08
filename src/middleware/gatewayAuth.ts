/**
 * Gateway request signatures for /api/edge — the same Ed25519 scheme as
 * pwallet-engine ingest (engine/src/pwallet_engine/app.py _authenticate):
 *
 *   X-Gateway-Id, X-Gateway-Timestamp (unix seconds), X-Gateway-Signature (base64)
 *   message = `${ts}\n${METHOD}\n${path}\n` + raw body   (path without query string)
 *
 * ±EDGE_SIGNATURE_MAX_SKEW_S (300 s). Unknown gateway, no key, pending and a
 * bad signature share one 401; only after the signature checks out is a
 * revoked gateway (403 GATEWAY_REVOKED) or archived farm (403 FARM_INACTIVE) named.
 * Needs the raw body: the edge router is mounted with express.raw before the
 * global JSON parser (src/server.ts).
 */
import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma';
import { env } from '../config/environment';

export interface EdgeGateway {
  id: string;
  farm_id: string;
  serial: string;
  name: string;
}

export interface EdgeRequest extends Request {
  gateway?: EdgeGateway;
  rawBody?: Buffer;
}

/** Engine-style error body: { error: { code, message, details? }, server_time }. */
export function edgeError(res: Response, status: number, code: string, message: string, details?: unknown): void {
  res.status(status).json({
    success: false,
    message,
    error: { code, message, ...(details !== undefined ? { details } : {}) },
    server_time: new Date().toISOString(),
  });
}

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function signingMessage(ts: string, method: string, path: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${ts}\n${method.toUpperCase()}\n${path}\n`, 'utf8'), body]);
}

/** Verify a base64 Ed25519 signature with a base64 raw 32-byte public key. */
export function verifyEd25519(publicKeyB64: string, signatureB64: string, message: Buffer): boolean {
  try {
    const raw = Buffer.from(publicKeyB64, 'base64');
    if (raw.length !== 32) return false;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signatureB64)) return false;
    const sig = Buffer.from(signatureB64, 'base64');
    if (sig.length !== 64) return false;
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: 'der', type: 'spki' });
    return crypto.verify(null, message, key, sig);
  } catch {
    return false;
  }
}

export async function gatewayAuth(req: EdgeRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const gwId = req.header('x-gateway-id');
    const ts = req.header('x-gateway-timestamp');
    const sig = req.header('x-gateway-signature');
    if (!gwId || !ts || !sig) {
      edgeError(res, 401, 'SIGNATURE_MISSING', 'X-Gateway-Id, X-Gateway-Timestamp and X-Gateway-Signature are required');
      return;
    }
    if (!/^\d{1,12}$/.test(ts)) {
      edgeError(res, 401, 'SIGNATURE_INVALID', 'X-Gateway-Timestamp must be unix seconds');
      return;
    }
    if (Math.abs(Date.now() / 1000 - Number(ts)) > env.EDGE_SIGNATURE_MAX_SKEW_S) {
      edgeError(res, 401, 'CLOCK_SKEW', 'Gateway clock is too far from server time');
      return;
    }
    const gw = await prisma.iotGateway.findUnique({
      where: { id: gwId },
      select: { id: true, farm_id: true, serial: true, name: true, public_key: true, status: true, farm: { select: { archived_at: true } } },
    });
    if (!gw || !gw.public_key || gw.status === 'pending') {
      edgeError(res, 401, 'SIGNATURE_INVALID', 'Gateway signature could not be verified');
      return;
    }
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const path = req.originalUrl.split('?')[0];
    if (!verifyEd25519(gw.public_key, sig, signingMessage(ts, req.method, path, body))) {
      edgeError(res, 401, 'SIGNATURE_INVALID', 'Gateway signature could not be verified');
      return;
    }
    if (gw.status === 'revoked') {
      edgeError(res, 403, 'GATEWAY_REVOKED', 'Gateway has been revoked');
      return;
    }
    if (gw.farm.archived_at) {
      edgeError(res, 403, 'FARM_INACTIVE', 'Farm is archived');
      return;
    }
    req.rawBody = body;
    req.gateway = { id: gw.id, farm_id: gw.farm_id, serial: gw.serial, name: gw.name };
    next();
  } catch (error) {
    next(error);
  }
}
