import { AlertCircle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface IFacetsFailureProps {
  /** The sentence: the session facets could not be read. */
  message: string;
  /** The reason, from the label map of the served failure code (never the code). */
  reason: string;
  retryLabel: string;
  onRetry: () => void;
}

/**
 * A facets read that failed (later_facets_error_render): the sentence, its reason and Retry, in place of the facets
 * cards. The rest of the session section stays as it is.
 */
const FacetsFailure = ({ message, reason, retryLabel, onRetry }: IFacetsFailureProps) => (
  <div className="flex flex-col items-center justify-center gap-2 rounded-xl bg-card py-8 ring-1 ring-foreground/10" role="status" data-testid="facets-failure">
    <AlertCircle className="h-5 w-5 text-muted-foreground" />
    <p className="text-sm text-muted-foreground">{message}</p>
    <p className="text-xs text-muted-foreground" data-testid="facets-failure-reason">{reason}</p>
    <Button variant="outline" size="sm" onClick={onRetry}>
      <RefreshCw className="mr-1.5 h-3 w-3" />
      {retryLabel}
    </Button>
  </div>
);

export default FacetsFailure;
