export const fetchAgyLaunchCommand = async (
  resumeSessionId?: string | null,
): Promise<string> => {
  const res = await fetch('/api/agy/launch-command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resumeSessionId: resumeSessionId ?? null }),
  });
  if (!res.ok) {
    throw new Error('Failed to build Antigravity launch command');
  }
  const data = await res.json() as { command?: unknown };
  if (typeof data.command !== 'string' || !data.command.trim()) {
    throw new Error('Invalid Antigravity launch command response');
  }
  return data.command;
};
