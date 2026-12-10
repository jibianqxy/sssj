'use strict';
/* Apple 通知 V2 JWS 验签。
   策略：生产必须验签到 Apple Root CA - G3；证书缺失时拒绝并记 security_log，绝不静默放行。
   APPLE_VERIFY=off 仅用于本地联调（会在启动日志明确告警）。 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CERT_PATH = process.env.APPLE_ROOT_CERT || path.join(ROOT, 'certs', 'AppleRootCA-G3.pem');

const VERIFY_OFF = process.env.APPLE_VERIFY === 'off';
let rootPem = null;
try { if (fs.existsSync(CERT_PATH)) rootPem = fs.readFileSync(CERT_PATH, 'utf8'); } catch {}

export function rootCertLoaded() { return !!rootPem; }
export function verifyMode() { return VERIFY_OFF ? 'OFF(本地联调)' : (rootPem ? 'ON' : 'ON-but-no-cert(WILL REJECT)'); }

function b64urlToBuf(s) { return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }

/* 解析并验签 JWS；失败抛错。成功返回外层 payload。 */
export function verifySignedPayload(jws) {
  if (!jws || typeof jws !== 'string') throw new Error('empty jws');
  const parts = jws.split('.');
  if (parts.length !== 3) throw new Error('bad jws format');
  const [h, p, s] = parts;
  let header, payload;
  try { header = JSON.parse(b64urlToBuf(h).toString()); } catch { throw new Error('bad jws header'); }
  try { payload = JSON.parse(b64urlToBuf(p).toString()); } catch { throw new Error('bad jws payload'); }

  if (VERIFY_OFF) return payload;

  if (header.alg !== 'ES256') throw new Error('unsupported alg: ' + header.alg);
  if (!Array.isArray(header.x5c) || header.x5c.length < 1) throw new Error('missing x5c');
  if (!rootPem) throw new Error('Apple Root CA G3 certificate not installed at ' + CERT_PATH);

  // 校验证书链：leaf ← intermediate ← root（x5c 顺序 leaf 在前）
  const chain = [...header.x5c];
  let trusted = false;
  try {
    const root = new crypto.X509Certificate(rootPem);
    // 最简单可靠：逐层 verify，顶层由 root 签发
    for (let i = 0; i < chain.length; i++) {
      const cert = new crypto.X509Certificate(Buffer.from(chain[i], 'base64'));
      const issuerCert = i + 1 < chain.length
        ? new crypto.X509Certificate(Buffer.from(chain[i + 1], 'base64'))
        : root;
      if (i === chain.length - 1) trusted = cert.verify(issuerCert.publicKey) || cert.fingerprint === root.fingerprint;
      else if (!cert.verify(issuerCert.publicKey)) throw new Error('chain broken at ' + i);
    }
    if (chain.length === 1) {
      const leaf = new crypto.X509Certificate(Buffer.from(chain[0], 'base64'));
      trusted = leaf.verify(root.publicKey);
    }
  } catch (e) {
    throw new Error('cert chain verify failed: ' + e.message);
  }
  if (!trusted) throw new Error('cert not chained to Apple Root CA G3');

  // 校验证书有效期
  const leaf = new crypto.X509Certificate(Buffer.from(chain[0], 'base64'));
  const now = Date.now();
  if (new Date(leaf.validFrom).getTime() > now || new Date(leaf.validTo).getTime() < now) throw new Error('cert expired');

  // ES256 签名验证：Apple JWS 签名是 raw r||s (64 bytes)，需转 DER
  const pub = leaf.publicKey;
  const sig = b64urlToBuf(s);
  if (sig.length !== 64) throw new Error('bad ES256 signature length');
  const der = rawSigToDer(sig);
  const data = Buffer.from(`${h}.${p}`, 'ascii');
  if (!crypto.verify('sha256', data, { key: pub, dsaEncoding: 'der' }, der)) throw new Error('JWS signature invalid');

  // audience / issuer（App Store Server Notification V2）
  if (payload.aud && payload.aud !== 'appstoreconnect-v1') throw new Error('bad aud: ' + payload.aud);
  return payload;
}

function rawSigToDer(raw) {
  const r = raw.subarray(0, 32), s = raw.subarray(32);
  const enc = b => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; let x = b.subarray(i); if (x[0] & 0x80) x = Buffer.concat([Buffer.from([0]), x]); return Buffer.concat([Buffer.from([0x02, x.length]), x]); };
  const R = enc(r), S = enc(s);
  const body = Buffer.concat([R, S]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

/* 解 signedTransactionInfo / signedRenewalInfo（同样走验签） */
export function decodeSignedData(jws) { return verifySignedPayload(jws); }
