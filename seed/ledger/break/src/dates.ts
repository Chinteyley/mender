/**
 * The calendar date printed on an invoice for a deadline. Deadlines are stored
 * in UTC and invoices show the UTC date, whatever timezone the server runs in.
 */
export function formatDue(iso: string): string {
  const d = new Date(iso);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}
