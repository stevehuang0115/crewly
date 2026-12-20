/**
 * Tests for stripNotifyMarkup — stripping or unwrapping PTY `[NOTIFY]`
 * protocol blocks before in-process / stream-json replies reach Slack or Chat.
 */

import { stripNotifyMarkup } from './notify-markup.utils.js';

describe('stripNotifyMarkup', () => {
  it('returns plain text untouched without reporting stripped', () => {
    expect(stripNotifyMarkup('MacBook Air is up to date.')).toEqual({
      text: 'MacBook Air is up to date.',
      stripped: false,
    });
    expect(stripNotifyMarkup('')).toEqual({ text: '', stripped: false });
  });

  it('leaves ordinary prose that merely mentions [NOTIFY] untouched', () => {
    const prose = 'PTY agents emit [NOTIFY] markers for the terminal gateway.';
    expect(stripNotifyMarkup(prose)).toEqual({ text: prose, stripped: false });
  });

  it('strips a trailing [NOTIFY]...[/NOTIFY] block while keeping the user-facing answer', () => {
    const raw = [
      '[Orc · iriss-air] MacBook Air (当前机器 iriss-air.lan) 已经自动升级到最新版本 (1.47.11) 了，不需要再手动升级。',
      '',
      '[NOTIFY]',
      'conversationId: slack-D0AC7NF5N7L-1797038329-437759:6a8669c2',
      'type: info',
      'title: Message Recovery Handled',
      '---',
      '关于 MacBook Air 升级的历史重复投递，我已经在之前的回复中处理并解决。',
      '[/NOTIFY]',
    ].join('\n');

    expect(stripNotifyMarkup(raw)).toEqual({
      text: '[Orc · iriss-air] MacBook Air (当前机器 iriss-air.lan) 已经自动升级到最新版本 (1.47.11) 了，不需要再手动升级。',
      stripped: true,
    });
  });

  it('unwraps the body when the entire reply is inside a [NOTIFY]...[/NOTIFY] block', () => {
    const raw = [
      '[NOTIFY]',
      'conversationId: slack-D0AC7NF5N7L-1797038329-437759',
      'type: info',
      'title: Upgrade Status',
      '---',
      'MacBook Air has been upgraded to 1.47.14.',
      '[/NOTIFY]',
    ].join('\n');

    expect(stripNotifyMarkup(raw)).toEqual({
      text: 'MacBook Air has been upgraded to 1.47.14.',
      stripped: true,
    });
  });

  it('preserves a bare speaker tag prefix when unwrapping a [NOTIFY]-only reply', () => {
    const raw = [
      '[Orc · iriss-air]',
      '[NOTIFY]',
      'conversationId: conv-1',
      'type: info',
      '---',
      'Everything is green.',
      '[/NOTIFY]',
    ].join('\n');

    expect(stripNotifyMarkup(raw)).toEqual({
      text: '[Orc · iriss-air] Everything is green.',
      stripped: true,
    });
  });

  it('unwraps legacy JSON [NOTIFY] payloads when there is no outer prose', () => {
    const raw = '[NOTIFY]{"conversationId":"c1","message":"Finished deploying."}[/NOTIFY]';
    expect(stripNotifyMarkup(raw)).toEqual({
      text: 'Finished deploying.',
      stripped: true,
    });
  });

  it('deduplicates repeated [NOTIFY]-only blocks', () => {
    const raw = [
      '[NOTIFY]\nconversationId: c1\n---\nTask complete.\n[/NOTIFY]',
      '[NOTIFY]\nconversationId: c1\n---\nTask complete.\n[/NOTIFY]',
    ].join('\n\n');

    expect(stripNotifyMarkup(raw)).toEqual({
      text: 'Task complete.',
      stripped: true,
    });
  });

  it('strips an unclosed trailing [NOTIFY] protocol block when output was cut off', () => {
    const raw = [
      'Restart finished cleanly.',
      '',
      '[NOTIFY]',
      'conversationId: conv-123',
      'type: info',
      '---',
      'Restart finished.',
    ].join('\n');

    expect(stripNotifyMarkup(raw)).toEqual({
      text: 'Restart finished cleanly.',
      stripped: true,
    });
  });

  it('keeps [NOTIFY] examples inside fenced code blocks untouched', () => {
    const raw = [
      'Here is the protocol format:',
      '```',
      '[NOTIFY]',
      'conversationId: conv-1',
      '---',
      'Example body',
      '[/NOTIFY]',
      '```',
    ].join('\n');

    expect(stripNotifyMarkup(raw)).toEqual({ text: raw, stripped: false });
  });

  it('returns empty string for an empty [NOTIFY][/NOTIFY] block', () => {
    expect(stripNotifyMarkup('[NOTIFY]\n[/NOTIFY]')).toEqual({
      text: '',
      stripped: true,
    });
  });
});
