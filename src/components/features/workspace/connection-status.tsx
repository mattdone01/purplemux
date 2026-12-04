import { useTranslations } from 'next-intl';
import { WifiOff, RefreshCw } from 'lucide-react';
import Spinner from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { reloadForReconnectRecovery } from '@/lib/ws-reload-recovery';
import { reconnectingMessage } from '@/hooks/use-terminal-websocket';
import type { TConnectionStatus, TDisconnectReason, TLostAttachReason } from '@/types/terminal';

interface IConnectionStatusProps {
  status: TConnectionStatus;
  retryCount: number;
  /**
   * A run of lost attaches names its served reason, through the label map, in place of the retry count. It stays up
   * while it is set, through the open of the next attach, until the first frame clears it.
   */
  lostAttachNotice: TLostAttachReason | null;
  disconnectReason: TDisconnectReason;
  onReconnect: () => void;
}

const ConnectionStatus = ({
  status,
  retryCount,
  lostAttachNotice,
  disconnectReason,
  onReconnect,
}: IConnectionStatusProps) => {
  const t = useTranslations('connection');
  const tc = useTranslations('common');
  // #183 r1 (4): the open of the next attach (its presence probe may wait 5 s) does not hide a run's notice; the first
  // frame clears it in the hook. 'connected' itself does not move.
  const showsNotice = lostAttachNotice !== null && (status === 'reconnecting' || status === 'connected');
  const isVisible = showsNotice || (status !== 'connected' && status !== 'session-ended');
  const shouldReload = disconnectReason === 'reconnect-exhausted';
  const reconnecting = reconnectingMessage(retryCount, lostAttachNotice);

  return (
    <div
      className={cn(
        'absolute top-3 right-3 z-10 flex items-center gap-2 rounded-md bg-terminal-bg/90 px-3 py-2 text-sm transition-opacity duration-150',
        isVisible ? 'animate-delayed-fade-in-long' : 'pointer-events-none opacity-0',
      )}
    >
      {status === 'connecting' && (
        <>
          <Spinner className="h-3 w-3 text-muted-foreground" />
          <span className="text-muted-foreground">{t('connecting')}</span>
        </>
      )}

      {(status === 'reconnecting' || showsNotice) && (
        <>
          <Spinner className="h-3 w-3 text-muted-foreground" />
          <span className="text-muted-foreground" data-testid="terminal-reconnecting">
            {t(reconnecting.key, reconnecting.values)}
          </span>
        </>
      )}

      {status === 'disconnected' && (
        <>
          <WifiOff className="h-4 w-4 text-muted-foreground" />
          <span className="text-muted-foreground">
            {disconnectReason === 'max-connections'
              ? t('maxConnections')
              : disconnectReason === 'pty-error'
                ? t('ptyError')
                : t('disconnected')}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="ml-1 h-7 gap-1 px-2 text-foreground hover:text-foreground"
            onClick={shouldReload ? () => reloadForReconnectRecovery('terminal') : onReconnect}
          >
            <RefreshCw className="h-3 w-3" />
            {shouldReload ? tc('refresh') : t('reconnect')}
          </Button>
        </>
      )}
    </div>
  );
};

export default ConnectionStatus;
