import { type AnchorHTMLAttributes, type ReactNode, useSyncExternalStore } from 'react';

/**
 * Where the console is: the URL's fragment, so the Sentinel serves one page and a link copied from it opens the same
 * view. `#/runs/novelist/goal-1` reads as ['runs', 'novelist', 'goal-1'].
 */
function read(): string[] {
  const h = location.hash.replace(/^#\/?/, '');
  try {
    return h === '' ? [] : h.split('/').map(decodeURIComponent);
  } catch {
    return [];
  }
}

let current = read();
let currentHash = location.hash;
const subscribers = new Set<() => void>();
window.addEventListener('hashchange', () => {
  current = read();
  currentHash = location.hash;
  for (const f of subscribers) f();
});

function subscribe(f: () => void): () => void {
  subscribers.add(f);
  return () => subscribers.delete(f);
}

export function useRoute(): string[] {
  useSyncExternalStore(subscribe, () => currentHash);
  return current;
}

/** The fragment for a route: `href('runs', project, group)`. */
export const href = (...parts: string[]): string => `#/${parts.map(encodeURIComponent).join('/')}`;

export function navigate(...parts: string[]): void {
  const h = href(...parts);
  if (location.hash !== h) location.hash = h;
}

export function Link({ to, children, ...rest }: { to: string[]; children: ReactNode } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'>) {
  return (
    <a href={href(...to)} {...rest}>
      {children}
    </a>
  );
}
