import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './App';
import { Announcer } from './components/a11y/Announcer';
import { PwaToasts } from './components/pwa/PwaToasts';
import { Toaster } from './components/ui/sonner';
// Self-hosted variable fonts (SPEC-016 Phase 2). Bundled by Vite and precached
// by the service worker, so they render offline with no external request.
import '@fontsource-variable/hanken-grotesk';
import '@fontsource-variable/hanken-grotesk/wght-italic.css';
import '@fontsource-variable/newsreader';
import '@fontsource-variable/newsreader/wght-italic.css';
import '@fontsource-variable/jetbrains-mono';
import './index.css';
import { registerMutationDefaults } from './lib/articles';
import {
  persister,
  PERSIST_BUSTER,
  pruneNonReplayablePausedMutations,
  shouldDehydrateMutation,
  shouldDehydrateQuery,
} from './lib/persister';
import { queryClient } from './lib/queryClient';
import { initTheme } from './lib/theme';

initTheme();

// Register the read/star mutation logic before the persister can resume any
// mutation that was queued while offline in a previous session.
registerMutationDefaults(queryClient);

// Replay queued offline mutations the moment the network returns.
window.addEventListener('online', () => {
  void queryClient.resumePausedMutations();
});

const container = document.getElementById('root');
if (!container) throw new Error('Root element #root not found');

createRoot(container).render(
  <StrictMode>
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={{
        persister,
        maxAge: 7 * 24 * 60 * 60 * 1000,
        buster: PERSIST_BUSTER,
        dehydrateOptions: { shouldDehydrateQuery, shouldDehydrateMutation },
      }}
      onSuccess={() => {
        // Drop old persisted mutations that have no offline replay support,
        // then resume the read-state ones whose defaults are registered above.
        pruneNonReplayablePausedMutations(queryClient);
        void queryClient.resumePausedMutations();
      }}
    >
      <BrowserRouter>
        <App />
      </BrowserRouter>
      <PwaToasts />
      <Toaster />
      <Announcer />
      {import.meta.env.DEV && <ReactQueryDevtools initialIsOpen={false} />}
    </PersistQueryClientProvider>
  </StrictMode>,
);
