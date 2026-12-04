import { RefreshCw, Terminal } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface ITimelineReadFailureProps {
  /** The sentence: the timeline could not be read. */
  message: string;
  /** The reason, from the label map of the served failure code (never the code). */
  reason: string;
  retryLabel: string;
  onRetry: () => void;
}

/**
 * The live read of the transcript failed and the client holds no entries (later_timeline_empty_on_error): the sentence,
 * its reason and Retry, in place of an empty timeline.
 */
export const TimelineReadFailedState = ({ message, reason, retryLabel, onRetry }: ITimelineReadFailureProps) => (
  <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground" role="status" data-testid="timeline-read-failed">
    <Terminal size={32} className="opacity-40" />
    <div className="text-center">
      <p className="text-sm font-medium">{message}</p>
      <p className="mt-1 text-xs" data-testid="timeline-read-failed-reason">{reason}</p>
    </div>
    <Button variant="outline" size="xs" onClick={onRetry}>
      <RefreshCw size={12} />
      {retryLabel}
    </Button>
  </div>
);

/**
 * The live read failed while the client holds entries (a re-read after a rewrite): they stay, and this line says that
 * they may be old, with its reason and Retry.
 */
export const TimelineReadFailedBanner = ({ message, reason, retryLabel, onRetry }: ITimelineReadFailureProps) => (
  <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
    <div
      className="pointer-events-auto flex items-center gap-1.5 rounded-full bg-muted px-3 py-1 text-xs text-muted-foreground shadow-sm"
      role="status"
      data-testid="timeline-read-failed-banner"
    >
      <span>{message}</span>
      <span data-testid="timeline-read-failed-reason">{reason}</span>
      <Button variant="outline" size="xs" className="h-5 rounded-full px-2 text-xs" onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  </div>
);
