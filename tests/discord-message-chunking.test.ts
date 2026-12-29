const mockRestPost = jest.fn();
const mockSetToken = jest.fn(() => ({ post: mockRestPost }));
const mockRestCtor = jest.fn((_options?: unknown) => ({ setToken: mockSetToken }));

let clientReady = false;
const mockUsersFetch = jest.fn();
const mockChannelsFetch = jest.fn();
const mockClientCtor = jest.fn((options?: unknown) => ({
  options,
  isReady: () => clientReady,
  once: jest.fn(),
  on: jest.fn(),
  login: jest.fn(),
  destroy: jest.fn(),
  users: { fetch: mockUsersFetch },
  channels: { fetch: mockChannelsFetch },
}));

jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({ add: jest.fn(), getJob: jest.fn() })),
  Worker: jest.fn().mockImplementation(() => ({ on: jest.fn() })),
}));

jest.mock('discord.js', () => {
  const actual = jest.requireActual('discord.js');
  return {
    ...actual,
    Client: mockClientCtor,
    REST: mockRestCtor,
  };
});

import {
  DISCORD_MAX_CONTENT_LENGTH,
  editMessage,
  sendSignalToUser,
  splitDiscordContent,
} from '../src/services/discord/bot';

describe('Discord 2000-char message chunking and delivery', () => {
  beforeEach(() => {
    clientReady = false;
    mockRestCtor.mockClear();
    mockSetToken.mockClear();
    mockRestPost.mockReset();
    mockUsersFetch.mockReset();
    mockChannelsFetch.mockReset();
  });

  test('splitDiscordContent returns single chunk when text fits within 2000 chars', () => {
    const shortText = '🌅 港股盘前市场分析\n\n一切正常';
    expect(splitDiscordContent(shortText)).toEqual([shortText]);
  });

  test('splitDiscordContent splits long multi-section report cleanly along paragraph boundaries', () => {
    const sectionA = `【AI 宏观与大盘盘前研判】\n${'宏观分析内容。'.repeat(200)}`;
    const sectionB = `【宏观体制与领先指标】\n${'指标数据行。\n'.repeat(80)}`;
    const sectionC = `【隔夜重点快讯摘要】\n${'重要快讯条目。\n'.repeat(50)}`;
    const report = [sectionA, sectionB, sectionC].join('\n\n');

    expect(report.length).toBeGreaterThan(DISCORD_MAX_CONTENT_LENGTH);

    const chunks = splitDiscordContent(report);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeGreaterThan(0);
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_CONTENT_LENGTH);
    }
    const rejoined = chunks.join('\n\n');
    expect(rejoined).toContain('【AI 宏观与大盘盘前研判】');
    expect(rejoined).toContain('【宏观体制与领先指标】');
    expect(rejoined).toContain('【隔夜重点快讯摘要】');
  });

  test('splitDiscordContent avoids splitting UTF-16 surrogate pairs across chunk boundaries', () => {
    // Index 1999 is the high surrogate of '🌅' (2 UTF-16 code units).
    const prefix = 'a'.repeat(1999);
    const text = `${prefix}🌅${'b'.repeat(20)}`;
    const chunks = splitDiscordContent(text);

    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toBe(prefix);
    expect(chunks[0].length).toBe(1999);
    expect(chunks[1].startsWith('🌅')).toBe(true);
  });

  test('sendSignalToUser sends sequential gateway DM chunks for oversized text', async () => {
    clientReady = true;
    const dmSend = jest.fn()
      .mockResolvedValueOnce({ id: 'msg-1', channelId: 'dm-1' })
      .mockResolvedValueOnce({ id: 'msg-2', channelId: 'dm-1' });
    mockUsersFetch.mockResolvedValueOnce({
      createDM: jest.fn().mockResolvedValueOnce({ send: dmSend }),
    });

    const longReport = `${'第一部分内容。'.repeat(180)}\n\n${'第二部分内容。'.repeat(120)}`;
    expect(longReport.length).toBeGreaterThan(DISCORD_MAX_CONTENT_LENGTH);

    const receipt = await sendSignalToUser('1028509142110978089', longReport);

    expect(receipt).toEqual({ messageId: 'msg-2', channelId: 'dm-1' });
    expect(dmSend).toHaveBeenCalledTimes(2);
    for (const [sentChunk] of dmSend.mock.calls) {
      expect(typeof sentChunk).toBe('string');
      expect((sentChunk as string).length).toBeLessThanOrEqual(DISCORD_MAX_CONTENT_LENGTH);
    }
    expect(mockRestPost).not.toHaveBeenCalled();
  });

  test('sendSignalToUser resumes remaining chunks via REST without duplicating already-sent gateway chunks', async () => {
    clientReady = true;
    const dmSend = jest.fn()
      .mockResolvedValueOnce({ id: 'gw-msg-1', channelId: 'dm-1' })
      .mockRejectedValueOnce(new Error('gateway chunk 2 failed'));
    mockUsersFetch.mockResolvedValueOnce({
      createDM: jest.fn().mockResolvedValueOnce({ send: dmSend }),
    });
    mockRestPost
      .mockResolvedValueOnce({ id: 'rest-dm-1' })
      .mockResolvedValueOnce({ id: 'rest-msg-2' });

    const longReport = `${'第一部分。'.repeat(300)}\n\n${'第二部分。'.repeat(150)}`;
    const receipt = await sendSignalToUser('1028509142110978089', longReport);

    expect(receipt).toEqual({ messageId: 'rest-msg-2', channelId: 'rest-dm-1' });
    expect(dmSend).toHaveBeenCalledTimes(2);
    // 1 call to create DM channel + 1 call for chunk #2 only (chunk #1 already sent via gateway)
    expect(mockRestPost).toHaveBeenCalledTimes(2);
  });

  test('sendSignalToUser splits object message content and attaches embeds/components to final REST chunk', async () => {
    clientReady = false;
    mockRestPost
      .mockResolvedValueOnce({ id: 'dm-channel-9' })
      .mockResolvedValueOnce({ id: 'msg-part-1' })
      .mockResolvedValueOnce({ id: 'msg-part-2' });

    const embeds = [{ title: 'Signal Card' }];
    const components = [{ type: 1, components: [] }];
    const longContent = `${'分析正文。'.repeat(250)}\n\n${'补充说明。'.repeat(150)}`;

    const receipt = await sendSignalToUser('1028509142110978089', {
      content: longContent,
      embeds,
      components,
    });

    expect(receipt).toEqual({ messageId: 'msg-part-2', channelId: 'dm-channel-9' });
    expect(mockRestPost).toHaveBeenCalledTimes(3);

    const firstBody = mockRestPost.mock.calls[1][1].body;
    const secondBody = mockRestPost.mock.calls[2][1].body;
    expect(firstBody.content.length).toBeLessThanOrEqual(DISCORD_MAX_CONTENT_LENGTH);
    expect(firstBody.embeds).toBeUndefined();
    expect(firstBody.components).toBeUndefined();

    expect(secondBody.content.length).toBeLessThanOrEqual(DISCORD_MAX_CONTENT_LENGTH);
    expect(secondBody.embeds).toEqual(embeds);
    expect(secondBody.components).toEqual(components);
  });

  test('editMessage truncates oversized content to 2000 characters', async () => {
    const mockEdit = jest.fn().mockResolvedValueOnce(undefined);
    mockChannelsFetch.mockResolvedValueOnce({
      isTextBased: () => true,
      messages: {
        fetch: jest.fn().mockResolvedValueOnce({ edit: mockEdit }),
      },
    });

    await editMessage('channel-1', 'msg-1', { content: 'x'.repeat(2500), components: [] });

    expect(mockEdit).toHaveBeenCalledTimes(1);
    const edited = mockEdit.mock.calls[0][0];
    expect(edited.content.length).toBe(DISCORD_MAX_CONTENT_LENGTH);
    expect(edited.content.endsWith('…')).toBe(true);
    expect(edited.components).toEqual([]);
  });
});
