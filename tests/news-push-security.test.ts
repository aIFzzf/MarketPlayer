import { fetchAStockNews, buildEastMoneyExternalId } from '../src/services/news/sources/a-stock';
import {
  buildSignalEmailHtml,
  buildWarningSignalEmailHtml,
  buildNewsOnlyEmailHtml,
} from '../src/services/email/formatter';
import { isBlockedSsrfHost, notificationSettingsSchema } from '../src/services/notification/settings';
import { proxyAwareFetch } from '../src/utils/http';
import type { NewsItem, RiskCheckResult, Signal, SignalDelivery } from '../src/models/signal';
import type { AccountSnapshot } from '../src/models/position';

jest.mock('../src/utils/http', () => ({ proxyAwareFetch: jest.fn() }));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe('Eastmoney A-stock deterministic unique externalId', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('generates distinct SHA-256 externalIds for multiple news items of the same stock', async () => {
    const payload = {
      result: {
        data: [
          {
            SECURITY_CODE: '600519',
            ACTIVE_TIME: '2026-12-14 09:30:00',
            TITLE: '贵州茅台(600519)发布一季度业绩快报',
            CONTENT: '净利润同比增长15%',
          },
          {
            SECURITY_CODE: '600519',
            ACTIVE_TIME: '2026-12-14 14:00:00',
            TITLE: '贵州茅台(600519)宣布特别分红方案',
            CONTENT: '拟每10股派发现金红利',
          },
        ],
      },
    };

    jest.mocked(proxyAwareFetch).mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
    } as unknown as Response);

    const items = await fetchAStockNews();
    expect(items).toHaveLength(2);
    expect(items[0].externalId).toMatch(/^[a-f0-9]{64}$/);
    expect(items[1].externalId).toMatch(/^[a-f0-9]{64}$/);
    expect(items[0].externalId).not.toBe('600519');
    expect(items[0].externalId).not.toBe(items[1].externalId);

    // Deterministic across repeated calls
    expect(items[0].externalId).toBe(
      buildEastMoneyExternalId('600519', '2026-12-14 09:30:00', '贵州茅台(600519)发布一季度业绩快报'),
    );
  });
});

describe('Email HTML formatter escaping and URL validation', () => {
  const baseSignal = {
    id: 'sig-1',
    symbol: '<img src=x onerror=alert(1)>',
    market: 'us',
    direction: 'long',
    suggestedPositionPct: 10,
    confidence: 85,
    reasoning: '<script>alert("xss")</script> & "quoted" \'single\'',
    stopLossPct: 5,
    takeProfitPct: 15,
    trailingStopPct: null,
  } as unknown as Signal;

  const baseDelivery = {
    id: 'del-1',
    signalId: 'sig-1',
    userId: 'user-1',
    sentAt: new Date('2026-12-14T00:00:00Z'),
  } as unknown as SignalDelivery;

  const baseRisk = {
    passed: true,
    warningMessages: ['<b>warn</b> & <script>x</script>'],
  } as unknown as RiskCheckResult;

  it('escapes dynamic fields in buildSignalEmailHtml and buildWarningSignalEmailHtml', () => {
    const ok = buildSignalEmailHtml(baseSignal, baseDelivery, baseRisk, {} as AccountSnapshot, 100);
    expect(ok.html).not.toContain('<script>');
    expect(ok.html).not.toContain('<img src=x');
    expect(ok.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(ok.html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &quot;quoted&quot; &#39;single&#39;');

    const warn = buildWarningSignalEmailHtml(baseSignal, baseDelivery, baseRisk, 100);
    expect(warn.html).not.toContain('<script>');
    expect(warn.html).not.toContain('<b>warn</b>');
    expect(warn.html).toContain('&lt;b&gt;warn&lt;/b&gt; &amp; &lt;script&gt;x&lt;/script&gt;');
  });

  it('escapes dynamic fields and rejects non-http(s) URLs in buildNewsOnlyEmailHtml', () => {
    const maliciousNews = {
      id: 'news-1',
      source: '<b>src</b>',
      externalId: 'ext-1',
      title: '<script>alert(1)</script> Apple news',
      content: 'body',
      url: 'javascript:alert(1)',
      market: 'us',
      symbols: ['AAPL'],
      triggerType: 'news',
      aiProcessed: true,
      publishedAt: new Date(),
      createdAt: new Date(),
    } as unknown as NewsItem;

    const { html } = buildNewsOnlyEmailHtml(maliciousNews, {
      sentiment: 'positive',
      importance: 'high',
      summary: '<img src=x onerror=alert(2)>',
      impact: '<svg onload=alert(3)>',
    });

    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('javascript:alert(1)');
    expect(html).not.toContain('查看原文');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;svg onload=alert(3)&gt;');

    const safeNews = { ...maliciousNews, url: 'https://news.example.com/a?x=1&y=2' };
    const safeRes = buildNewsOnlyEmailHtml(safeNews, {
      sentiment: 'neutral',
      importance: 'medium',
      summary: 'ok',
      impact: 'ok',
    });
    expect(safeRes.html).toContain('href="https://news.example.com/a?x=1&amp;y=2"');
  });
});

describe('SSRF host validation helper', () => {
  it.each([
    'localhost',
    'sub.localhost',
    '127.0.0.1',
    '127.1.2.3',
    '10.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '0.0.0.0',
    '[::1]',
    '::1',
    '[::ffff:7f00:1]',
    'printer.local',
    'metadata.google.internal',
  ])('blocks private/loopback/metadata host %s', host => {
    expect(isBlockedSsrfHost(host)).toBe(true);
  });

  it.each([
    'api.day.app',
    'hooks.slack.com',
    '172.15.0.1',
    '172.32.0.1',
    '8.8.8.8',
  ])('allows public host %s', host => {
    expect(isBlockedSsrfHost(host)).toBe(false);
  });

  it('accepts Bark shorthand key and public URLs in schema', () => {
    expect(notificationSettingsSchema.safeParse({ barkUrl: 'abc123_XYZ' }).success).toBe(true);
    expect(notificationSettingsSchema.safeParse({ webhookUrl: 'https://hooks.slack.com/services/T/B/X' }).success).toBe(true);
    expect(notificationSettingsSchema.safeParse({ webhookUrl: 'http://169.254.169.254/latest/meta-data/' }).success).toBe(false);
  });
});
