import { describeFeedError, formatMegabytes, type ImportOpmlResult } from '@rss/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api, ApiRequestError } from '@/lib/api';
import { fetchInstanceConfig, useInstanceConfig } from '@/lib/instance-config';

const DESCRIPTION =
  'Pick an OPML file exported from another reader. Folders and nesting are preserved, and feeds you already follow are skipped.';

/**
 * Pick an OPML file, import it, and show what happened. Used in Settings, and
 * in a dialog from the sidebar "+" menu and the first-run panel (#35).
 */
export function OpmlImportPanel({ autoFocus = false }: { autoFocus?: boolean }) {
  const queryClient = useQueryClient();
  const { data: config } = useInstanceConfig();
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportOpmlResult | null>(null);
  const [showFailures, setShowFailures] = useState(false);
  const maxBytes = config?.opmlMaxBytes;

  const importOpml = useMutation({
    meta: { inlineError: true },
    mutationFn: (opml: string) =>
      api<ImportOpmlResult>('/opml/import', { method: 'POST', body: { opml } }),
    onSuccess: (data) => {
      setResult(data);
      // New folders and feeds should appear in the sidebar immediately.
      queryClient.invalidateQueries({ queryKey: ['feeds'] });
      queryClient.invalidateQueries({ queryKey: ['folders'] });
      queryClient.invalidateQueries({ queryKey: ['counts'] });
    },
    onError: (err) => {
      if (!(err instanceof ApiRequestError)) {
        setError('Import failed');
        return;
      }
      setError(
        err.status === 413 && !err.body?.message
          ? 'That file is larger than the allowed OPML import limit.'
          : (err.body?.message ?? err.message),
      );
    },
  });

  async function resolveMaxBytes(): Promise<number | null> {
    if (typeof maxBytes === 'number') return maxBytes;
    try {
      const config = await fetchInstanceConfig(queryClient);
      return typeof config.opmlMaxBytes === 'number' ? config.opmlMaxBytes : null;
    } catch {
      return null;
    }
  }

  async function onPick(input: HTMLInputElement) {
    const file = input.files?.[0];
    setError(null);
    setResult(null);
    try {
      if (!file) return;
      const limit = await resolveMaxBytes();
      if (limit === null) {
        setError('Could not check the OPML size limit. Try again.');
        return;
      }
      if (file.size > limit) {
        setError(
          `That file is ${formatMegabytes(file.size)}; the limit is ${formatMegabytes(limit)}.`,
        );
        return;
      }
      let text: string;
      try {
        text = await file.text();
      } catch {
        setError('Could not read that file. Try again.');
        return;
      }
      importOpml.mutate(text);
    } finally {
      // Let the same file fire change again after a failure.
      input.value = '';
    }
  }

  return (
    <div>
      <input
        ref={fileRef}
        type="file"
        accept=".opml,.xml,text/xml,text/x-opml,application/xml"
        className="hidden"
        data-testid="opml-file"
        onChange={(e) => void onPick(e.currentTarget)}
      />
      <Button
        autoFocus={autoFocus}
        disabled={importOpml.isPending}
        onClick={() => fileRef.current?.click()}
      >
        <Upload className="size-4" />
        {importOpml.isPending ? 'Importing…' : 'Choose OPML file'}
      </Button>

      {typeof maxBytes === 'number' && (
        <p className="mt-2 text-xs text-muted-foreground">
          Maximum file size: {formatMegabytes(maxBytes)}.
        </p>
      )}

      {error && <p className="mt-3 text-sm text-destructive">{error}</p>}

      {result && (
        <div role="status" className="mt-4 rounded-md border bg-muted/40 p-3 text-sm">
          <p>
            Added <strong>{result.feedsAdded}</strong> feed
            {result.feedsAdded === 1 ? '' : 's'} in <strong>{result.foldersCreated}</strong> new
            folder
            {result.foldersCreated === 1 ? '' : 's'}. Skipped <strong>{result.skipped}</strong>{' '}
            already-subscribed.
          </p>
          {result.failed.length > 0 && (
            <div className="mt-2">
              <button
                className="text-destructive underline"
                onClick={() => setShowFailures((v) => !v)}
              >
                {result.failed.length} failed
              </button>
              {showFailures && (
                <ul className="mt-2 space-y-2 text-xs">
                  {result.failed.map((f, i) => (
                    <li
                      key={`${f.xmlUrl ?? f.title ?? i}`}
                      className="rounded border bg-background p-2"
                    >
                      <p className="font-medium">{f.title ?? '(untitled)'}</p>
                      {f.xmlUrl && <p className="break-all text-muted-foreground">{f.xmlUrl}</p>}
                      <p className="mt-1">{describeFeedError(f.reason).summary}</p>
                      {/* The raw error, out of the way: it can be long. */}
                      <details className="mt-1 text-muted-foreground">
                        <summary className="cursor-pointer">Details</summary>
                        <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono">
                          {f.reason}
                        </pre>
                      </details>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The Settings section text, for callers that show the panel elsewhere. */
export function OpmlImportDescription({ className }: { className?: string }) {
  return <p className={className}>{DESCRIPTION}</p>;
}

export function ImportOpmlDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Import subscriptions</DialogTitle>
        </DialogHeader>
        <OpmlImportDescription className="text-sm text-muted-foreground" />
        {/* Remounted per open, so an old result does not show again. */}
        {open && <OpmlImportPanel autoFocus />}
      </DialogContent>
    </Dialog>
  );
}
