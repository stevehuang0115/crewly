import React from 'react';
import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { GoToPalette, openGoTo } from './GoToPalette';

const Where: React.FC = () => <div data-testid="where">{useLocation().pathname}</div>;
const show = () =>
  render(
    <MemoryRouter initialEntries={['/settings']}>
      <GoToPalette />
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );

describe('GoToPalette', () => {
  it('stays closed until ⌘K or the button, and Escape closes it', () => {
    show();
    expect(screen.queryByTestId('go-to')).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    expect(screen.getByTestId('go-to')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByLabelText('Where to?'), { key: 'Escape' });
    expect(screen.queryByTestId('go-to')).not.toBeInTheDocument();
    act(() => openGoTo());
    expect(screen.getByTestId('go-to')).toBeInTheDocument();
  });

  it('finds a page under its old name and goes there on Enter', () => {
    show();
    act(() => openGoTo());
    const box = screen.getByLabelText('Where to?');
    fireEvent.change(box, { target: { value: 'dashboard' } });
    expect(screen.getByTestId('go-to-/')).toHaveTextContent('Today');
    expect(screen.getByTestId('go-to-/')).toHaveTextContent('you may know it as “dashboard”');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.getByTestId('where')).toHaveTextContent('/');
    expect(screen.queryByTestId('go-to')).not.toBeInTheDocument();
  });

  it('offers handing over a task first, and says so when nothing matches', () => {
    show();
    act(() => openGoTo());
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Hand over a task');
    fireEvent.change(screen.getByLabelText('Where to?'), { target: { value: 'zzzz' } });
    expect(screen.getByText('Nothing by that name. Try another word.')).toBeInTheDocument();
  });
});
