import fs from 'fs';
import path from 'path';
import type { ReactElement, ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import MessageImage, { MessageImageFace } from '@/components/features/timeline/message-image';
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
    expect(html).not.toContain('role="alert"');
  });

  it('a load that fails is reported', () => {
    const { node, onFail } = face(false);
    child(node as TNode, 'img').props.onError!();
    expect(onFail).toHaveBeenCalledOnce();
  });

  it('a failed image shows the sentence and Retry, and no image', () => {
    const { node, onRetry } = face(true);
    const html = renderToStaticMarkup(node);
    expect(html).toContain('role="alert"');
    expect(html).toContain('The image did not load');
    expect(html).not.toContain('<img');
    child(node as TNode, 'button').props.onClick!();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('each locale has the sentence', () => {
    const root = path.resolve(__dirname, '../../../messages');
    const missing = fs.readdirSync(root).filter((locale) =>
      !JSON.parse(fs.readFileSync(path.join(root, locale, 'timeline.json'), 'utf8')).imageNotLoaded);
    expect(missing).toEqual([]);
  });
});
