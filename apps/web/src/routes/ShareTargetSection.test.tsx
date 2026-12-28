import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ShareTargetSection } from './SettingsPage';

afterEach(() => vi.unstubAllGlobals());

test('shows a desktop bookmarklet link and code', () => {
  render(<ShareTargetSection />);
  expect(screen.getByRole('heading', { name: 'Share to Mood Reader' })).toBeInTheDocument();
  const code = screen.getByRole('textbox', { name: 'Bookmarklet code' });
  const link = screen.getByRole('link', { name: 'Subscribe in Mood Reader' });
  expect(code).toHaveValue(link.getAttribute('href'));
  expect(code).toHaveAttribute('readonly');
  expect(link.getAttribute('href')).toContain(`${window.location.origin}/subscribe`);
  expect(link.getAttribute('href')).toContain('encodeURIComponent(location.href)');
});

test('Copy code copies the bookmarklet and has a manual fallback', async () => {
  const writeText = vi.fn(async () => {});
  const select = vi.spyOn(HTMLInputElement.prototype, 'select');
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  render(<ShareTargetSection />);
  fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
  expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();

  vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
  fireEvent.click(screen.getByRole('button', { name: 'Copied' }));
  await waitFor(() => expect(select).toHaveBeenCalled());
  expect(screen.getByRole('status')).toHaveTextContent('This browser cannot copy here.');
});
