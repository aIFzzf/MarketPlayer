const fs = require('node:fs');
const path = require('node:path');
const { createHash, createPublicKey, verify } = require('node:crypto');
const { z } = require('zod');
const permissions = require('../permissions.json');

const POLICY = 'phase1-v1';
const MAX_AGE = 60 * 60 * 1000;

// A stable representation is used by the test producer, exception authority
// and verifier. Only public keys belong on a worker.
function encode(value) {
  return JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
}

function digest(value) {
  return createHash('sha256').update(encode(value)).digest('hex');
}

function readTrust() {
  const filename = process.env.MP_GATE_TRUST_FILE;
  if (!filename) return {};
  if (!path.isAbsolute(filename)) throw new Error('MP_GATE_TRUST_FILE must be absolute');
  return JSON.parse(fs.readFileSync(filename, 'utf8'));
}

const instant = z.string().datetime();
function isCurrent(issuedAt, expiresAt) {
  if (!instant.safeParse(issuedAt).success || !instant.safeParse(expiresAt).success) return false;
  const now = Date.now();
  const start = Date.parse(issuedAt);
  const end = Date.parse(expiresAt);
  return start <= now && now < end && end - start <= MAX_AGE;
}

function authorized(signed, role, permission, trust) {
  const identity = trust?.identities?.[role];
  const claim = signed?.payload;
  if (typeof identity?.principal !== 'string' || !identity.principal.trim() ||
      typeof identity.publicKey !== 'string' || !permissions[role]?.approve.includes(permission) ||
      !claim || claim.role !== role || claim.actor !== identity.principal ||
      claim.policyVersion !== POLICY || !isCurrent(claim.issuedAt, claim.expiresAt) ||
      typeof signed.signature !== 'string') return false;
  try {
    const key = createPublicKey(identity.publicKey);
    return key.asymmetricKeyType === 'ed25519' &&
      verify(null, Buffer.from(encode(claim)), key, Buffer.from(signed.signature, 'base64'));
  } catch {
    return false;
  }
}

function allowsException(signed, role, kind, key, evidenceDigest, failures, trust) {
  const allowed = trust?.waivable?.[kind];
  if (!Array.isArray(allowed) || !failures.length || !failures.every(f => allowed.includes(f))) return false;
  if (!authorized(signed, role, 'override', trust)) return false;
  const claim = signed.payload;
  return claim.kind === kind && claim.key === key && claim.evidenceDigest === evidenceDigest &&
    typeof claim.reason === 'string' && !!claim.reason.trim() &&
    encode(claim.failures) === encode(failures);
}

module.exports = { POLICY, MAX_AGE, encode, digest, readTrust, isCurrent, authorized, allowsException };
