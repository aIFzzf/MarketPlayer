import { config } from '../src/config';
import dotenv from 'dotenv';

describe('Configuration', () => {
  it.each([[undefined, true], ['true', true], ['false', false]] as const)(
    'parses NEWS_FILTER_COMMENTARY=%s as %s', (value, expected) => {
      const original = process.env.NEWS_FILTER_COMMENTARY;
      const loadEnv = jest.spyOn(dotenv, 'config').mockReturnValue({ parsed: {} });
      try {
        if (value === undefined) delete process.env.NEWS_FILTER_COMMENTARY;
        else process.env.NEWS_FILTER_COMMENTARY = value;
        jest.isolateModules(() => {
          expect(require('../src/config').config.NEWS_FILTER_COMMENTARY).toBe(expected);
        });
      } finally {
        loadEnv.mockRestore();
        if (original === undefined) delete process.env.NEWS_FILTER_COMMENTARY;
        else process.env.NEWS_FILTER_COMMENTARY = original;
      }
    });

  it.each([undefined, '', 're_test', '  re_test  '])('accepts optional RESEND_API_KEY %j', key => {
    const original = process.env.RESEND_API_KEY;
    const loadEnv = jest.spyOn(dotenv, 'config').mockReturnValue({ parsed: {} });
    try {
      if (key === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = key;
      jest.isolateModules(() => {
        expect(require('../src/config').config.RESEND_API_KEY).toBe(key?.trim());
      });
    } finally {
      loadEnv.mockRestore();
      if (original === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = original;
    }
  });

  it('should load environment variables', () => {
    expect(config).toBeDefined();
    expect(config.NODE_ENV).toBeDefined();
    expect(config.PORT).toBeDefined();
  });

  it('should have required database URLs', () => {
    expect(config.DATABASE_URL).toBeDefined();
    expect(config.REDIS_URL).toBeDefined();
  });

  it('should have encryption keys', () => {
    expect(config.ENCRYPTION_KEY).toBeDefined();
    expect(config.ENCRYPTION_IV).toBeDefined();
    expect(config.ENCRYPTION_KEY).toHaveLength(64);
    expect(config.ENCRYPTION_IV).toHaveLength(32);
  });
});

