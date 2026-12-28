import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { SHORTCUTS, type Shortcut } from '@/lib/shortcuts/registry';

/**
 * Render a shortcut's trigger as <kbd> chips ("g then g" for chords). A chip
 * has no key of its own: a chord can repeat a key, and the list below keys
 * the span around each chip.
 */
function KeyHint({ shortcut }: { shortcut: Shortcut }) {
  const kbd = (k: string) => (
    <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
      {k === ' ' ? 'Space' : k}
    </kbd>
  );
  if (shortcut.chord) {
    return (
      <span className="flex items-center gap-1">
        {kbd(shortcut.chord[0])}
        <span className="text-xs text-muted-foreground">then</span>
        {kbd(shortcut.chord[1])}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1">
      {shortcut.keys.map((k, i) => (
        <span key={k} className="flex items-center gap-1">
          {i > 0 && <span className="text-xs text-muted-foreground">or</span>}
          {kbd(k)}
        </span>
      ))}
    </span>
  );
}

export function ShortcutsOverlay({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  // Group in registry order so adding an entry needs no other edit.
  const groups = SHORTCUTS.reduce<Record<string, Shortcut[]>>((acc, s) => {
    (acc[s.group] ??= []).push(s);
    return acc;
  }, {});

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          {Object.entries(groups).map(([group, items]) => (
            <section key={group}>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {group}
              </h3>
              <ul className="divide-y">
                {items.map((s) => (
                  <li
                    key={s.label}
                    data-shortcut-row
                    className="flex items-center justify-between gap-4 py-1.5 text-sm"
                  >
                    <span>{s.label}</span>
                    <KeyHint shortcut={s} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
