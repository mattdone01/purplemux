import { useState } from 'react';
import { useTranslations } from 'next-intl';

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
  <div role="alert" className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
    <span>{message}</span>
    <button type="button" onClick={onRetry} className="font-medium text-foreground hover:underline">{retryLabel}</button>
  </div>
) : (
  <button type="button" onClick={() => openImageInNewTab(src)} className="cursor-zoom-in">
    <img src={src} alt="" className="max-h-[200px] w-auto rounded-md object-contain" loading="lazy" onError={onFail} />
  </button>
));

/** One attached image of a user message. Retry mounts a new `img`, so the browser asks the server again. */
const MessageImage = ({ src }: { src: string }) => {
  const t = useTranslations('timeline');
  const tc = useTranslations('common');
  const [failed, setFailed] = useState(false);
  return (
    <MessageImageFace
      src={src}
      failed={failed}
      message={t('imageNotLoaded')}
      retryLabel={tc('retry')}
      onFail={() => setFailed(true)}
      onRetry={() => setFailed(false)}
    />
  );
};

export default MessageImage;
