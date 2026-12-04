import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import useProgramClipboardStore, { type IProgramClipboardRequest } from '@/hooks/use-program-clipboard-store';
import { copyToClipboard } from '@/lib/clipboard';
import { PROGRAM_CLIPBOARD_COPY_DELAY_MS, visibleClipboardText } from '@/lib/terminal-clipboard-policy';

interface IProgramClipboardSheetProps {
  text: string;
  /** `Date.now()` when the sheet opened: Copy stays disabled for the copy delay after it. */
  shownAt: number;
  /** Gets the text this sheet shows. */
  onCopy: (shownText: string) => void;
  onCancel: () => void;
}

/**
 * The whole text a program asked to copy, and the one button that copies it. Copy is disabled
 * until the sheet showed for the copy delay, and again after its first press.
 */
export const ProgramClipboardSheet = ({ text, shownAt, onCopy, onCancel }: IProgramClipboardSheetProps) => {
  const t = useTranslations('terminal');
  const [armed, setArmed] = useState(false);
  const [pressed, setPressed] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setArmed(true), Math.max(0, shownAt + PROGRAM_CLIPBOARD_COPY_DELAY_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [shownAt]);
  const copy = () => {
    setPressed(true);
    onCopy(text);
  };
  const lines = text.split('\n').length;
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <AlertDialogContent className="sm:max-w-2xl">
        <AlertDialogHeader>
          <AlertDialogTitle>{t('programClipboardTitle')}</AlertDialogTitle>
          <AlertDialogDescription>{t('programClipboardDescription', { chars: text.length, lines })}</AlertDialogDescription>
        </AlertDialogHeader>
        <pre
          data-testid="program-clipboard-text"
          className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted p-3 font-mono text-xs"
        >
          {visibleClipboardText(text)}
        </pre>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onCancel}>{t('programClipboardCancel')}</AlertDialogCancel>
          <AlertDialogAction disabled={!armed || pressed} onClick={copy}>{t('programClipboardCopy')}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

/** One open request: its sheet, and the copy that runs inside Copy's click. */
export const ProgramClipboardRequestSheet = ({ request, onClose }: { request: IProgramClipboardRequest; onClose: () => void }) => {
  const t = useTranslations('terminal');
  const onCopy = (shownText: string) => {
    // The store copies once, only the text the sheet showed, and only after the copy delay.
    const text = useProgramClipboardStore.getState().confirm(shownText);
    if (text === null) return;
    // Inside the click: the write starts in the user's gesture.
    void copyToClipboard(text).then((ok) => {
      if (ok) toast.success(t('copyPaneSuccess'), { duration: 1500 });
      else toast.error(t('programClipboardFailed'));
    });
  };
  return <ProgramClipboardSheet text={request.text} shownAt={request.shownAt} onCopy={onCopy} onCancel={onClose} />;
};

/** Mounted once at the app root; shows the open request, if any. */
const ProgramClipboardDialog = () => {
  const pending = useProgramClipboardStore((s) => s.pending);
  const dismiss = useProgramClipboardStore((s) => s.dismiss);
  return pending ? <ProgramClipboardRequestSheet key={pending.id} request={pending} onClose={dismiss} /> : null;
};

export default ProgramClipboardDialog;
