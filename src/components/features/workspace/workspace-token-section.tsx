import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { KeyRound } from 'lucide-react';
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
import { Button } from '@/components/ui/button';

/** Workspace token rotation: asks the server to end this workspace's token. A refused or failed call is `failed`. */
export const requestWorkspaceTokenRotation = async (
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<'rotated' | 'failed'> => {
  try {
    const res = await fetchImpl(`/api/workspace/${encodeURIComponent(workspaceId)}/token/rotate`, { method: 'POST' });
    return res.ok ? 'rotated' : 'failed';
  } catch {
    return 'failed';
  }
};

interface IWorkspaceTokenSectionProps {
  workspaceId: string;
  workspaceName: string;
  /** Tests only: start with the confirm step open. */
  initialConfirmOpen?: boolean;
}

const WorkspaceTokenSection = ({ workspaceId, workspaceName, initialConfirmOpen = false }: IWorkspaceTokenSectionProps) => {
  const t = useTranslations('workspace');
  const tc = useTranslations('common');
  const [confirmOpen, setConfirmOpen] = useState(initialConfirmOpen);
  const [busy, setBusy] = useState(false);

  const rotate = async () => {
    setBusy(true);
    const outcome = await requestWorkspaceTokenRotation(workspaceId);
    setBusy(false);
    setConfirmOpen(false);
    if (outcome === 'rotated') toast.success(t('tokenRotated', { name: workspaceName }));
    else toast.error(t('tokenRotateFailed'));
  };

  return (
    <div className="space-y-2 border-t pt-3" data-testid="workspace-token">
      <div>
        <p className="text-sm font-medium">{t('tokenTitle')}</p>
        <p className="text-xs text-muted-foreground">{t('tokenDescription')}</p>
      </div>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirmOpen(true)}>
        <KeyRound className="h-3.5 w-3.5" />
        {t('tokenRotate')}
      </Button>
      <AlertDialog open={confirmOpen} onOpenChange={(open) => { if (!busy) setConfirmOpen(open); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('tokenRotateConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('tokenRotateConfirm', { name: workspaceName })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{tc('cancel')}</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => void rotate()}>
              {t('tokenRotate')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default WorkspaceTokenSection;
