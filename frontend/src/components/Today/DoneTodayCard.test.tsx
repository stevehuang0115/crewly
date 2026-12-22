import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DoneTodayCard } from './DoneTodayCard';
import { fetchTickets } from '@/services/tickets.service';

vi.mock('@/services/tickets.service', () => ({ fetchTickets: vi.fn() }));

const show = () => render(<MemoryRouter><DoneTodayCard /></MemoryRouter>);

describe('DoneTodayCard', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists what finished today and links to the board', async () => {
    vi.mocked(fetchTickets).mockResolvedValue({
      tickets: [
        { id: 't1', title: 'Launch post', completedAt: new Date().toISOString() },
        { id: 't2', title: 'Last week', completedAt: '2020-01-01T00:00:00Z' },
      ],
      columns: {},
    } as never);
    show();
    expect(await screen.findByText('Launch post')).toBeInTheDocument();
    expect(screen.queryByText('Last week')).not.toBeInTheDocument();
    expect(fetchTickets).toHaveBeenCalledWith({ column: 'done' });
    expect(screen.getByRole('link', { name: 'Open the board' })).toHaveAttribute('href', '/tickets');
  });

  it('shows nothing when nothing finished, or the board cannot be read', async () => {
    vi.mocked(fetchTickets).mockRejectedValue(new Error('down'));
    const { container } = show();
    await Promise.resolve();
    expect(container).toBeEmptyDOMElement();
  });
});
