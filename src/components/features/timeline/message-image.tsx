import { useReducer } from 'react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

const openImageInNewTab = (src: string) => {
  const match = src.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    window.open(src, '_blank', 'noopener,noreferrer');
    return;
  }
  const [, mime, b64] = match;
  const bytes = atob(b64);
  const buf = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) buf[i] = bytes.charCodeAt(i);
  const blobUrl = URL.createObjectURL(new Blob([buf], { type: mime }));
  window.open(blobUrl, '_blank', 'noopener,noreferrer');
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
};

/** One attached image's state: whether its last load failed, and when the person last asked for it again. */
export interface IMessageImageState { failed: boolean; retriedAt: number | null }

export const MESSAGE_IMAGE_START: IMessageImageState = { failed: false, retriedAt: null };

export const messageImageStep = (
  state: IMessageImageState, event: { type: 'fail' } | { type: 'retry'; at: number },
): IMessageImageState => (event.type === 'fail' ? { ...state, failed: true } : { failed: false, retriedAt: event.at });

/**
 * The URL to load. After a Retry it has a query of its own, so the browser asks the server and not its cache, which can
 * hold the bad copy for a day. A data: or blob: URL is the image itself and takes none.
 */
export const messageImageSrc = (src: string, retriedAt: number | null): string =>
  (retriedAt === null || /^(data|blob):/.test(src) ? src : `${src}${src.includes('?') ? '&' : '?'}retry=${retriedAt}`);

/** Both faces are at least this high, so the list does not jump when an image fails or is asked for again. */
const MIN_HEIGHT = 'min-h-16';

interface IMessageImageFaceProps {
  src: string;
  failed: boolean;
  message: string;
  retryLabel: string;
  onFail: () => void;
  onRetry: () => void;
}

/** An image that did not load says so and offers Retry: an empty frame would read as no image. */
export const MessageImageFace = ({ src, failed, message, retryLabel, onFail, onRetry }: IMessageImageFaceProps) => (failed ? (
  <div role="status" className={cn(MIN_HEIGHT, 'flex items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground')}>
    <span>{message}</span>
    <button type="button" onClick={onRetry} className="font-medium text-foreground hover:underline">{retryLabel}</button>
  </div>
) : (
  <button type="button" onClick={() => openImageInNewTab(src)} className={cn(MIN_HEIGHT, 'cursor-zoom-in')}>
    <img src={src} alt="" className="max-h-[200px] w-auto rounded-md object-contain" loading="lazy" onError={onFail} />
  </button>
));

/** One attached image of a user message. */
const MessageImage = ({ src }: { src: string }) => {
  const t = useTranslations('timeline');
  const tc = useTranslations('common');
  const [state, step] = useReducer(messageImageStep, MESSAGE_IMAGE_START);
  return (
    <MessageImageFace
      src={messageImageSrc(src, state.retriedAt)}
      failed={state.failed}
      message={t('imageNotLoaded')}
      retryLabel={tc('retry')}
      onFail={() => step({ type: 'fail' })}
      onRetry={() => step({ type: 'retry', at: Date.now() })}
    />
  );
};

export default MessageImage;
