import crypto from 'crypto';
import { config } from '../src/config';
import { encrypt, decrypt } from '../src/utils/encryption';

describe('Encryption', () => {
  it('should encrypt and decrypt text correctly using AES-256-GCM', () => {
    const originalText = 'test-api-key-12345';
    const encrypted = encrypt(originalText);
    const decrypted = decrypt(encrypted);

    expect(encrypted).not.toBe(originalText);
    expect(encrypted).toMatch(/^gcm:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(decrypted).toBe(originalText);
  });

  it('should produce different encrypted values for same input with random IV', () => {
    const text = 'same-text';
    const encrypted1 = encrypt(text);
    const encrypted2 = encrypt(text);

    expect(encrypted1).not.toBe(encrypted2);
    expect(decrypt(encrypted1)).toBe(text);
    expect(decrypt(encrypted2)).toBe(text);
  });

  it('should handle empty strings', () => {
    const encrypted = encrypt('');
    expect(encrypted).toMatch(/^gcm:[0-9a-f]{24}:[0-9a-f]{32}:$/);
    expect(decrypt(encrypted)).toBe('');
  });

  it('should reject tampered GCM ciphertexts and malformed payloads', () => {
    const encrypted = encrypt('sensitive-broker-secret');
    const [prefix, ivHex, tagHex, cipherHex] = encrypted.split(':');
    const tamperedCipher = `${prefix}:${ivHex}:${tagHex}:${cipherHex.slice(0, -2)}${cipherHex.endsWith('00') ? 'ff' : '00'}`;
    expect(() => decrypt(tamperedCipher)).toThrow();
    expect(() => decrypt('gcm:bad:format')).toThrow('Invalid GCM ciphertext format');
    expect(() => decrypt('gcm:zz:zz:zz')).toThrow('Invalid GCM ciphertext hex payload');
  });

  it('should remain backward-compatible with legacy AES-256-CBC ciphertexts', () => {
    const key = Buffer.from(config.ENCRYPTION_KEY, 'hex');
    const iv = Buffer.from(config.ENCRYPTION_IV, 'hex');
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    const legacyEncrypted = cipher.update('legacy-oauth-token', 'utf8', 'hex') + cipher.final('hex');

    expect(decrypt(legacyEncrypted)).toBe('legacy-oauth-token');
  });
});

