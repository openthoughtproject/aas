import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ThemeProvider } from '@/lib/theme';
import { App } from '@/app';
import './index.css';

// The one style element a library adds at run time (Radix's scroll lock) carries the nonce the Sentinel put in this
// page, so the content-security policy can refuse every other inline style.
const nonce = document.querySelector<HTMLMetaElement>('meta[name="aas-nonce"]')?.content;
if (nonce !== undefined && nonce !== '') (globalThis as { __webpack_nonce__?: string }).__webpack_nonce__ = nonce;

const queries = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: true } } });
const root = document.getElementById('root');
if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <ThemeProvider>
        <QueryClientProvider client={queries}>
          <TooltipProvider delayDuration={300}>
            <App />
          </TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </StrictMode>,
  );
}
