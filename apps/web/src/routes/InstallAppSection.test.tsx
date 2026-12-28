import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import type * as PwaModule from '@/lib/pwa';
import { InstallAppSection } from './SettingsPage';

const pwa = vi.hoisted(() => ({
  canInstall: false,
  standalone: false,
  platform: 'ios' as 'ios' | 'android' | 'desktop',
  promptInstall: vi.fn(),
}));

vi.mock('@/lib/pwa', async (importOriginal) => {
  const actual = await importOriginal<typeof PwaModule>();
  return {
    ...actual,
    useInstallPrompt: () => ({
      canInstall: pwa.canInstall,
      standalone: pwa.standalone,
      promptInstall: pwa.promptInstall,
    }),
    installPlatform: () => pwa.platform,
  };
});

beforeEach(() => {
  pwa.canInstall = false;
  pwa.standalone = false;
  pwa.platform = 'ios';
  pwa.promptInstall.mockClear();
});

test('hides the section when already installed standalone', () => {
  pwa.standalone = true;
  const { container } = render(<InstallAppSection />);
  expect(container).toBeEmptyDOMElement();
});

test('shows the one-click install button when beforeinstallprompt is available', () => {
  pwa.canInstall = true;
  render(<InstallAppSection />);
  expect(screen.getByRole('heading', { name: 'Install app' })).toBeInTheDocument();
  expect(screen.getByText(/Add Mood Reader to your home screen/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Install Mood Reader' }));
  expect(pwa.promptInstall).toHaveBeenCalledOnce();
  expect(screen.queryByText(/Install from your browser/)).not.toBeInTheDocument();
});

test('shows iOS manual steps when no install prompt is available', () => {
  render(<InstallAppSection />);
  expect(screen.getByText(/Add Mood Reader to your home screen/)).toBeInTheDocument();
  expect(screen.getByText('Open Share, then choose Add to Home Screen.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Install Mood Reader' })).not.toBeInTheDocument();
});

test('shows Android manual steps on Android', () => {
  pwa.platform = 'android';
  render(<InstallAppSection />);
  expect(
    screen.getByText('Open the browser menu, then choose Install app or Add to Home screen.'),
  ).toBeInTheDocument();
});

test('shows desktop manual steps on desktop browsers', () => {
  pwa.platform = 'desktop';
  render(<InstallAppSection />);
  expect(screen.getByText(/install icon in the address bar/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Install Mood Reader' })).not.toBeInTheDocument();
});
