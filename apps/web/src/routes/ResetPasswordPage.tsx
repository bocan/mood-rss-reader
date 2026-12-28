import { Rss } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { ApiRequestError } from '@/lib/api';
import { useResetPassword } from '@/lib/auth';

/** Redeem a one-time admin-created password reset link. */
export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const token = params.get('token')?.trim() ?? '';
  const navigate = useNavigate();
  const reset = useResetPassword();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);

  const tooShort = password.length > 0 && password.length < 8;
  const mismatch = confirm.length > 0 && password !== confirm;
  const valid = token.length > 0 && password.length >= 8 && password === confirm;

  function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!valid) return;
    reset.mutate(
      { token, newPassword: password },
      {
        onSuccess: () => navigate('/', { replace: true }),
        onError: (err) =>
          setError(
            err instanceof ApiRequestError
              ? (err.body?.message ?? err.message)
              : 'Could not reset the password.',
          ),
      },
    );
  }

  return (
    <div className="flex h-full items-center justify-center p-4">
      <div className="w-full max-w-sm rounded-xl border bg-card p-6 shadow-sm">
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <Rss className="size-7 text-primary" />
          <h1 className="text-xl font-semibold tracking-tight">Choose a new password</h1>
          <p className="text-sm text-muted-foreground">Set a new password for your account.</p>
        </div>

        {!token ? (
          <div className="space-y-4 text-center text-sm text-muted-foreground">
            <p>This reset link has no token.</p>
            <Link to="/login" className="text-primary hover:underline">
              Go to sign in
            </Link>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <label className="block space-y-1">
              <span className="text-sm font-medium">New password</span>
              <input
                type="password"
                required
                minLength={8}
                maxLength={256}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
                aria-describedby="new-password-hint"
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </label>
            <p id="new-password-hint" className="text-xs text-muted-foreground">
              At least 8 characters.
            </p>
            <label className="block space-y-1">
              <span className="text-sm font-medium">Confirm new password</span>
              <input
                type="password"
                required
                minLength={8}
                maxLength={256}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="new-password"
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </label>
            {tooShort && <p className="text-xs text-destructive">Use at least 8 characters.</p>}
            {mismatch && <p className="text-xs text-destructive">Passwords do not match.</p>}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <Button type="submit" className="w-full" disabled={!valid || reset.isPending}>
              {reset.isPending ? 'Resetting…' : 'Reset password'}
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              <Link to="/login" className="text-primary hover:underline">
                Back to sign in
              </Link>
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
