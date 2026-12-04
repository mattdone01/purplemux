import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface ILoadOlderFailureProps {
  /** The sentence: the earlier messages could not be read. */
  message: string;
  /** The reason, from the label map of the served failure code (never the code). */
  reason: string;
  retryLabel: string;
  onRetry: () => void;
}

/**
 * An older page that could not be read (later_timeline_empty_on_error): the sentence, its reason and Retry, in place
 * of "Load earlier messages". The messages already shown stay.
 */
const LoadOlderFailure = ({ message, reason, retryLabel, onRetry }: ILoadOlderFailureProps) => (
  <div className="flex flex-col items-center gap-1 py-2 text-xs text-muted-foreground" role="status" data-testid="load-older-failure">
    <span>{message}</span>
    <span data-testid="load-older-failure-reason">{reason}</span>
    <Button variant="ghost" size="sm" className="h-7 text-xs text-muted-foreground" onClick={onRetry}>
      <RefreshCw size={12} className="mr-1" />
      {retryLabel}
    </Button>
  </div>
);

export default LoadOlderFailure;
