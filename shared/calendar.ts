/**
 * Queries today's working-hours availability window and formats a concise summary
 * without retaining any calendar entries. Returns undefined if unavailable.
 */
export async function summarizeTodayAvailability(
  fetchFreeBusy: (from: string, to: string) => Promise<{ busy: Array<{ start: string; end: string }> }>,
): Promise<string | undefined> {
  const today = new Date().toISOString().slice(0, 10);
  const from = `${today}T09:00:00Z`;
  const to = `${today}T17:00:00Z`;
  const result = await fetchFreeBusy(from, to).catch(() => null);
  if (!result) return undefined;
  const count = result.busy.length;
  return count === 0 ? `Open today (${today})` : `${count} busy block${count === 1 ? "" : "s"} today (${today})`;
}
