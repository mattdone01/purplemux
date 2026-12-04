import Head from 'next/head';
import type { GetServerSideProps } from 'next';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Circle } from 'lucide-react';
import Spinner from '@/components/ui/spinner';
import ResetFailure from '@/components/reset/reset-failure';
import { runTmuxReset, type TResetStepStatus } from '@/lib/tmux-reset-client';

type TStepStatus = TResetStepStatus;

interface IStep {
  label: string;
  status: TStepStatus;
}

const StepIcon = ({ status }: { status: TStepStatus }) => {
  switch (status) {
    case 'running':
      return <Spinner className="h-4 w-4 text-claude-active" />;
    case 'done':
      return <Check className="h-4 w-4 text-positive" />;
    case 'error':
      return <Circle className="h-4 w-4 text-negative" />;
    default:
      return <Circle className="h-4 w-4 text-muted-foreground/40" />;
  }
};

const ResetPage = () => {
  const t = useTranslations('reset');

  const initialSteps: IStep[] = [
    { label: t('stepCleanup'), status: 'pending' },
    { label: t('stepReset'), status: 'pending' },
    { label: t('stepDone'), status: 'pending' },
  ];

  const [steps, setSteps] = useState<IStep[]>(initialSteps);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);

  const updateStep = (index: number, status: TStepStatus) => {
    setSteps((prev) => prev.map((s, i) => (i === index ? { ...s, status } : s)));
  };

  useEffect(() => {
    let cancelled = false;

    void runTmuxReset({
      postReset: () => fetch('/api/tmux/reset', { method: 'POST' }),
      sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
      navigate: (url) => { window.location.href = url; },
      isCancelled: () => cancelled,
      updateStep,
      fail: (reason) => {
        setErrorMsg(t('resetFailed'));
        setErrorDetail(reason);
      },
    });
    return () => { cancelled = true; };
  }, [t]);

  return (
    <>
      <Head>
        <title>{t('pageTitle')}</title>
      </Head>
      <div className="flex min-h-svh items-center justify-center p-6">
        <div className="w-full max-w-xs space-y-6">
          <h1 className="text-lg font-semibold text-center">{t('title')}</h1>
          <div className="space-y-3">
            {steps.map((step, i) => (
              <div key={i} className="flex items-center gap-3">
                <StepIcon status={step.status} />
                <span className={`text-sm ${step.status === 'pending' ? 'text-muted-foreground/40' : 'text-foreground'}`}>
                  {step.label}
                </span>
              </div>
            ))}
          </div>
          {errorMsg && <ResetFailure message={errorMsg} detail={errorDetail} />}
        </div>
      </div>
    </>
  );
};

export const getServerSideProps: GetServerSideProps = async (context) => {
  const { requireAuth } = await import('@/lib/require-auth');
  const { loadMessagesServer } = await import('@/lib/load-messages');
  return requireAuth(context, async () => {
    const messages = await loadMessagesServer();
    return { props: { messages } };
  }, { skipPreflight: true });
};

export default ResetPage;
