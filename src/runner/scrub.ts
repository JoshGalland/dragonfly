// Secrets never reach a run's log: the runner removes the exact values it passed into the sandbox (run token, Claude
// token, git credentials it saw), and both the runner and the server remove anything shaped like a known token.
const SECRET_RE = /\b(dfly_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{32,})/g;

/** Replace token-shaped strings with their prefix and [redacted]. */
export function scrubSecrets(s: string): string {
  return s.replace(SECRET_RE, (m) => {
    const cut = m.indexOf('_');
    return `${m.slice(0, cut > 0 && cut < 12 ? cut + 1 : 3)}[redacted]`;
  });
}

/** A scrubber that also removes these exact values (at least 8 characters, to avoid mangling ordinary words). */
export function scrubberFor(values: (string | undefined | null)[]): (s: string) => string {
  const exact = [...new Set(values.filter((v): v is string => !!v && v.length >= 8))].sort((a, b) => b.length - a.length);
  return (s: string) => {
    let out = s;
    for (const v of exact) if (out.includes(v)) out = out.split(v).join('[redacted]');
    return scrubSecrets(out);
  };
}
