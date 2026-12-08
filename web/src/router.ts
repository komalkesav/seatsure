import { useEffect, useState } from 'react';

// A hash router in a few lines instead of a router package: the app has six
// screens, and "#/journeys/abc" works from a plain static file server with no
// rewrite rules.

export function go(path: string): void {
  window.location.hash = path;
}

function currentPath(): string {
  return window.location.hash.slice(1) || '/';
}

export function usePath(): string {
  const [path, setPath] = useState(currentPath);
  useEffect(() => {
    const onChange = () => setPath(currentPath());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return path;
}

// "/journeys/:id" against "/journeys/abc" gives { id: "abc" }; no match gives null.
export function match(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split('/');
  const got = path.split('?')[0]!.split('/');
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i]!;
    const g = got[i]!;
    if (w.startsWith(':')) params[w.slice(1)] = decodeURIComponent(g);
    else if (w !== g) return null;
  }
  return params;
}
