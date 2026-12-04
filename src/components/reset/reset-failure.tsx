interface IResetFailureProps {
  message: string;
  /** The server's reason, shown under the message; none keeps the message alone. */
  detail: string | null;
}

const ResetFailure = ({ message, detail }: IResetFailureProps) => (
  <div className="space-y-1 text-center">
    <p className="text-sm text-negative">{message}</p>
    {detail && <p className="text-xs text-muted-foreground" data-testid="reset-failure-detail">{detail}</p>}
  </div>
);

export default ResetFailure;
