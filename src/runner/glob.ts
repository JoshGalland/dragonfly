// Path globs for never-touch lists, matched against repository paths (forward slashes, no leading slash).
//   **   any number of folders (including none);  *  anything but a slash;  ?  one character but a slash.
// A pattern without a slash matches the name at any depth, like .gitignore ("*.pem" matches certs/a.pem).

const cache = new Map<string, RegExp>();

export function globToRegExp(pattern: string): RegExp {
  const hit = cache.get(pattern);
  if (hit) return hit;
  let p = pattern.trim().replace(/^\.\//, '');
  if (!p.includes('/')) p = `**/${p}`;
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === '*' && p[i + 1] === '*') {
      const slash = p[i + 2] === '/';
      re += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const out = new RegExp(`^${re}$`);
  cache.set(pattern, out);
  return out;
}

/** The paths that match any of the globs. */
export function matchAny(paths: string[], globs: string[]): string[] {
  if (!globs.length) return [];
  const res = globs.map(globToRegExp);
  return paths.filter((path) => {
    const p = path.replace(/^\.\//, '');
    return res.some((r) => r.test(p));
  });
}

/** A concrete path that the glob matches, for tests and the fake agent (e.g. .github/workflows/** → .github/workflows/x). */
export function exampleFor(pattern: string): string {
  let p = pattern.trim().replace(/^\.\//, '').replace(/^\*\*\//, '');
  p = p.replace(/\*\*/g, 'x').replace(/\*/g, 'x').replace(/\?/g, 'x');
  return p.endsWith('/') ? `${p}x` : p;
}
