import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { ExportSubscriptionsSection } from './SettingsPage';

test('downloads OPML with the Mood Reader filename', () => {
  render(<ExportSubscriptionsSection />);
  const link = screen.getByRole('link', { name: 'Download OPML' });
  expect(link).toHaveAttribute('href', '/api/opml/export');
  expect(link).toHaveAttribute('download', 'mood-reader-subscriptions.opml');
});
