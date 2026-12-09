import { User } from '../src/models/user';
import { sendEmail, isEmailConfigured } from '../src/services/email/mailer';
import { emailChannel } from '../src/services/notification/channels/legacy';
import { NotificationPayload } from '../src/services/notification/types';

jest.mock('../src/services/email/mailer', () => ({ sendEmail: jest.fn(), isEmailConfigured: jest.fn() }));

const user = { email: 'reader@example.com' } as User;
const payload: NotificationPayload = {
  eventType: 'news', urgency: 'normal', title: '市场动态', body: '第一行\n第二行',
  workbenchUrl: 'https://market.example/trade.html?market=us&symbol=AAPL', deepLinkUrl: '',
  metadata: { market: 'us', symbol: 'AAPL', url: 'https://news.example/article?a=1&b=2' },
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(sendEmail).mockResolvedValue({ messageId: 'email-id' });
  jest.mocked(isEmailConfigured).mockReturnValue(true);
});

async function html(changes: Partial<NotificationPayload> = {}): Promise<string> {
  await expect(emailChannel.send(user, { ...payload, ...changes })).resolves.toEqual({ messageId: 'email-id' });
  return jest.mocked(sendEmail).mock.calls.at(-1)![0].html;
}

it('requires both a recipient and a configured email transport', () => {
  expect(emailChannel.isConfigured(user)).toBe(true);
  expect(emailChannel.isConfigured({ ...user, email: null })).toBe(false);
  jest.mocked(isEmailConfigured).mockReturnValue(false);
  expect(emailChannel.isConfigured(user)).toBe(false);
});

it.each([['news', '资讯'], ['signal', 'AI 信号'], ['order', '订单回报'], ['protection', '持仓保护'], ['daily_review', '每日复盘']] as const)(
  'renders the %s event badge in a styled Chinese card', async (eventType, label) => {
    const result = await html({ eventType });
    for (const text of ['<!DOCTYPE html>', 'lang="zh-CN"', 'name="viewport"', 'role="presentation"',
      'max-width:600px', label, '美股 · AAPL', '市场动态', '第一行<br>第二行', '打开工作台']) expect(result).toContain(text);
    expect(sendEmail).toHaveBeenCalledWith({ to: user.email, subject: payload.title, html: result });
  });

it.each([['low', '低优先级'], ['normal', '普通'], ['high', '重要'], ['critical', '紧急']] as const)(
  'renders %s urgency', async (urgency, label) => {
    expect(await html({ urgency })).toContain(`>${label}</span>`);
  });

it('escapes title, body, market, symbol and link attributes while preserving line breaks', async () => {
  const result = await html({ title: '<img src=x onerror="alert(1)">', body: '<script>"x" & \'y\'</script>\r\n下一行\r末行',
    metadata: { market: '<market>', symbol: '<symbol> " & \'', url: 'https://news.example/article' },
    workbenchUrl: 'https://market.example/trade?x="&y=1',
  });
  expect(result).not.toContain('<img');
  expect(result).not.toContain('<script>');
  expect(result).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  expect(result).toContain('&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;<br>下一行<br>末行');
  expect(result).toContain('&lt;MARKET&gt; · &lt;symbol&gt; &quot; &amp; &#39;');
  expect(result).toContain('href="https://market.example/trade?x=%22&amp;y=1"');
});

it.each(['http://localhost:3000/trade.html', 'http://127.0.0.1:8080/trade.html',
  'https://LOCALHOST/trade.html', 'http://localhost.:3000/trade.html', 'http://[::1]:3000/trade.html', ''])(
  'prefers the external article over workbench %s', async workbenchUrl => {
    const result = await html({ workbenchUrl });
    expect(result).toContain('href="https://news.example/article?a=1&amp;b=2"');
    expect(result).toContain('>查看原文</a>');
    expect(result).not.toContain('>打开工作台</a>');
  });

it('retains a public workbench even when an article is available', async () => {
  const result = await html();
  expect(result).toContain('href="https://market.example/trade.html?market=us&amp;symbol=AAPL"');
  expect(result).not.toContain('https://news.example');
});

it.each([undefined, null, 42, {}, '', 'invalid', 'javascript:alert(1)', 'file:///tmp/article',
  'http://localhost/article', 'http://127.0.0.1/article', 'http://[::1]/article', 'https://user:pass@news.example/article'])(
  'ignores invalid or local article metadata %j', async url => {
    const result = await html({ workbenchUrl: 'http://localhost:3000/trade.html', metadata: { url } });
    expect(result).toContain('href="http://localhost:3000/trade.html"');
    expect(result).toContain('>打开工作台</a>');
  });

it('handles absent metadata and omits unsafe CTA links', async () => {
  const result = await html({ metadata: undefined as unknown as NotificationPayload['metadata'], workbenchUrl: 'javascript:alert(1)' });
  expect(result).toContain('市场动态');
  expect(result).not.toContain('href=');
  expect(result).not.toContain('undefined');
});

it.each(['hk', 'a', 'btc', 'custom'])('renders a market tag without a symbol for %s', async market => {
  const result = await html({ metadata: { market } });
  expect(result).toContain(({ hk: '港股', a: 'A股', btc: '加密货币', custom: 'CUSTOM' })[market]!);
});

it('propagates failed send receipts', async () => {
  jest.mocked(sendEmail).mockResolvedValue(null);
  await expect(emailChannel.send(user, payload)).resolves.toBeNull();
});
