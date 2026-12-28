import { Navigate, Route, Routes, useLocation } from 'react-router';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { useSession } from '@/lib/auth';
import { useLiveEvents } from '@/lib/live-events';
import { loginRedirectPath, postLoginPath } from '@/lib/login-redirect';
import { AdminPage } from '@/routes/AdminPage';
import { LoginPage } from '@/routes/LoginPage';
import { ReaderPage } from '@/routes/ReaderPage';
import { ResetPasswordPage } from '@/routes/ResetPasswordPage';
import { SettingsPage } from '@/routes/SettingsPage';

function LiveEventsBridge() {
  useLiveEvents();
  return null;
}

export function App() {
  // isPending, not isLoading: while the persisted cache restores, the session
  // query is pending but not yet fetching (isLoading false). Routing then
  // would read "signed out" and bounce through /login, which drops a deep
  // link's ?article= on the way back.
  const { data: user, isPending, isPaused, isError } = useSession();
  const location = useLocation();
  const next = postLoginPath(location.search);
  const loginPath = loginRedirectPath(location.pathname, location.search);

  if (isPending && isPaused) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-sm text-muted-foreground">
        Offline. Connect to the internet to sign in.
      </div>
    );
  }

  if (isPending) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Loading…
      </div>
    );
  }

  if (isError && user === undefined) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-sm text-muted-foreground">
        Could not check your session. Reload the page to try again.
      </div>
    );
  }

  return (
    <ErrorBoundary resetKey={`${location.pathname}${location.search}`}>
      {user && <LiveEventsBridge key={user.id} />}
      <Routes>
        <Route path="/login" element={user ? <Navigate to={next} replace /> : <LoginPage />} />
        <Route path="/register" element={user ? <Navigate to={next} replace /> : <LoginPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route
          path="/subscribe"
          element={user ? <ReaderPage /> : <Navigate to={loginPath} replace />}
        />
        <Route path="/" element={user ? <ReaderPage /> : <Navigate to={loginPath} replace />} />
        <Route
          path="/settings"
          element={user ? <SettingsPage /> : <Navigate to={loginPath} replace />}
        />
        <Route
          path="/admin"
          element={
            user?.role === 'admin' ? (
              <AdminPage />
            ) : (
              <Navigate to={user ? '/' : loginPath} replace />
            )
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </ErrorBoundary>
  );
}
