import crypto from 'crypto';
import { config } from '../config';

const GCM_ALGORITHM = 'aes-256-gcm';
const LEGACY_CBC_ALGORITHM = 'aes-256-cbc';
const GCM_PREFIX = 'gcm:';
const GCM_IV_BYTES = 12;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const HEX_32_RE = /^[0-9a-fA-F]{32}$/;
const HEX_24_RE = /^[0-9a-fA-F]{24}$/;
const HEX_EVEN_RE = /^(?:[0-9a-fA-F]{2})*$/;

function getEncryptionKey(): Buffer {
  if (!HEX_64_RE.test(config.ENCRYPTION_KEY)) {
    throw new Error('Invalid ENCRYPTION_KEY: expected 64 hex characters');
  }
  return Buffer.from(config.ENCRYPTION_KEY, 'hex');
}

function getLegacyEncryptionIV(): Buffer {
  if (!HEX_32_RE.test(config.ENCRYPTION_IV)) {
    throw new Error('Invalid ENCRYPTION_IV: expected 32 hex characters');
  }
  return Buffer.from(config.ENCRYPTION_IV, 'hex');
}

export function encrypt(text: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(GCM_IV_BYTES);

  const cipher = crypto.createCipheriv(GCM_ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${GCM_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decrypt(encryptedText: string): string {
  const key = getEncryptionKey();

  if (encryptedText.startsWith(GCM_PREFIX)) {
    const parts = encryptedText.split(':');
    if (parts.length !== 4) {
      throw new Error('Invalid GCM ciphertext format');
    }
    const [, ivHex, tagHex, cipherHex] = parts;
    if (!HEX_24_RE.test(ivHex) || !HEX_32_RE.test(tagHex) || !HEX_EVEN_RE.test(cipherHex)) {
      throw new Error('Invalid GCM ciphertext hex payload');
    }
    const decipher = crypto.createDecipheriv(GCM_ALGORITHM, key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(cipherHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  }

  // Legacy AES-256-CBC backward compatibility
  const iv = getLegacyEncryptionIV();
  const decipher = crypto.createDecipheriv(LEGACY_CBC_ALGORITHM, key, iv);
  let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
  decrypted += decipher.final('utf8');

  return decrypted;
}

// 生成随机密钥的辅助函数（用于初始化）
export function generateEncryptionKey(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function generateEncryptionIV(): string {
  return crypto.randomBytes(16).toString('hex');
}

