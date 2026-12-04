import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface IPaneAgentModePromptProps {
  modeName: string;
  /** The switch runs: its check asks the server first. */
  switching: boolean;
  onSwitch: () => void;
  onDismiss: () => void;
  className?: string;
}

const PaneAgentModePrompt = ({ modeName, switching, onSwitch, onDismiss, className }: IPaneAgentModePromptProps) => {
  const t = useTranslations('terminal');
  const tc = useTranslations('common');

  return (
    <div
      className={cn(
        'absolute right-3 bottom-3 z-20 flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 shadow-lg animate-[fadeIn_200ms_ease-out]',
        className,
      )}
    >
      <span className="text-xs text-muted-foreground">{t('switchToAgentMode', { name: modeName })}</span>
      <Button
        variant="default"
        size="sm"
        className="h-6 px-2 text-[11px]"
        disabled={switching}
        onClick={onSwitch}
      >
        {t('switchMode')}
      </Button>
      <button
        className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:text-foreground"
        onClick={onDismiss}
        aria-label={tc('close')}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};

export default PaneAgentModePrompt;
