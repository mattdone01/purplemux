import fs from 'fs';
import path from 'path';
import type { ReactElement, ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import MessageImage, { MESSAGE_IMAGE_START, MessageImageFace, messageImageSrc, messageImageStep } from '@/components/features/timeline/message-image';
import common from '../../../messages/en/common.json';
import timeline from '../../../messages/en/timeline.json';

// An attached image that cannot be read (#196 r1 (8)): the tile says so and offers Retry, never an empty frame.

const SRC = '/api/uploads/ws-1/tab-1/a.png';
const face = (failed: boolean) => {
  const on = { onFail: vi.fn(), onRetry: vi.fn() };
  return { ...on, node: MessageImageFace({ src: SRC, failed, message: 'The image did not load', retryLabel: 'Retry', ...on }) };
};
type TNode = ReactElement<{ children?: ReactNode; onClick?: () => void; onError?: () => void }>;
const child = (node: TNode, type: string): TNode =>
  [node.props.children].flat().find((c): c is TNode => (c as TNode | undefined)?.type === type)!;

describe('an attached image', () => {
  it('starts as the image, with no failure said', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ timeline, common }}><MessageImage src={SRC} /></NextIntlClientProvider>,
    );
    expect(html).toContain(`src="${SRC}"`);
    expect(html).not.toContain('role="status"');
  });

  it('a load that fails is reported', () => {
    const { node, onFail } = face(false);
    child(node as TNode, 'img').props.onError!();
    expect(onFail).toHaveBeenCalledOnce();
  });

  it('a failed image shows the sentence and Retry, and no image', () => {
    const { node, onRetry } = face(true);
    const html = renderToStaticMarkup(node);
    expect(html).toContain('role="status"');
    expect(html).toContain('The image did not load');
    expect(html).not.toContain('<img');
    child(node as TNode, 'button').props.onClick!();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('both faces have the same least height, so the list does not jump', () => {
    const least = [true, false].map((failed) => /\bmin-h-\S+/.exec((face(failed).node as ReactElement<{ className: string }>).props.className)?.[0]);
    expect(least[0]).toBeDefined();
    expect(least[1]).toBe(least[0]);
  });

  it('a load that fails, a Retry, and a Retry that fails', () => {
    const failed = messageImageStep(MESSAGE_IMAGE_START, { type: 'fail' });
    expect(failed).toEqual({ failed: true, retriedAt: null });
    const retried = messageImageStep(failed, { type: 'retry', at: 5 });
    expect(retried).toEqual({ failed: false, retriedAt: 5 });
    const again = messageImageStep(retried, { type: 'fail' });
    expect(again).toEqual({ failed: true, retriedAt: 5 });
    expect(messageImageStep(again, { type: 'retry', at: 9 })).toEqual({ failed: false, retriedAt: 9 });
  });

  it('a Retry asks for a URL that the browser has no copy of; a URL that is the image itself stays', () => {
    expect(messageImageSrc(SRC, null)).toBe(SRC);
    expect(messageImageSrc(SRC, 5)).toBe(`${SRC}?retry=5`);
    expect(messageImageSrc(`${SRC}?a=1`, 5)).toBe(`${SRC}?a=1&retry=5`);
    for (const src of ['data:image/png;base64,AA', 'blob:http://x/1']) expect(messageImageSrc(src, 5)).toBe(src);
  });

  it('each locale has the sentence', () => {
    const root = path.resolve(__dirname, '../../../messages');
    const missing = fs.readdirSync(root).filter((locale) =>
      !JSON.parse(fs.readFileSync(path.join(root, locale, 'timeline.json'), 'utf8')).imageNotLoaded);
    expect(missing).toEqual([]);
  });
});
