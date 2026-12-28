import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { ThemePickerButton } from './ThemePicker';

vi.mock('@/lib/theme', () => ({
  useTheme: () => ({ theme: 'auto', setTheme: vi.fn(), preview: vi.fn() }),
}));

test('the theme picker exposes dialog semantics and manages focus', async () => {
  render(<ThemePickerButton />);
  const trigger = screen.getByRole('button', { name: 'Theme' });
  expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
  expect(trigger).toHaveAttribute('aria-expanded', 'false');

  trigger.focus();
  fireEvent.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: 'Theme' });
  await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));

  fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(trigger).toHaveFocus();
});
