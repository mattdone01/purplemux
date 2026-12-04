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
import useProgramClipboardStore from '@/hooks/use-program-clipboard-store';
import { copyToClipboard } from '@/lib/clipboard';
import { visibleClipboardText } from '@/lib/terminal-clipboard-policy';

interface IProgramClipboardSheetProps {
  text: string;
  onCopy: () => void;
  onCancel: () => void;
}

/** The whole text a program asked to copy, and the one button that copies it. */
export const ProgramClipboardSheet = ({ text, onCopy, onCancel }: IProgramClipboardSheetProps) => {
  const t = useTranslations('terminal');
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
          <AlertDialogAction onClick={onCopy}>{t('programClipboardCopy')}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

/** Mounted once at the app root; shows the open request, if any. */
const ProgramClipboardDialog = () => {
  const t = useTranslations('terminal');
  const pending = useProgramClipboardStore((s) => s.pending);
  const dismiss = useProgramClipboardStore((s) => s.dismiss);
  if (!pending) return null;

  const { text } = pending;
  const onCopy = () => {
    // Inside the click: the write starts in the user's gesture.
    void copyToClipboard(text).then((ok) => {
      if (ok) toast.success(t('copyPaneSuccess'), { duration: 1500 });
      else toast.error(t('programClipboardFailed'));
    });
    dismiss();
  };

  return <ProgramClipboardSheet text={text} onCopy={onCopy} onCancel={dismiss} />;
};

export default ProgramClipboardDialog;
