import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { HandlerPicker, findHandler, handlerSentence } from './HandlerPicker';

const teams = {
  teams: [
    { id: 't1', name: 'Product', leaderName: 'Sam' },
    { id: 't2', name: 'Support' },
  ],
  defaultTeam: 't1',
};

describe('HandlerPicker', () => {
  it('words a team by its leader', () => {
    expect(handlerSentence(teams.teams[0])).toBe('Sam, team leader of Product');
    expect(handlerSentence(teams.teams[1])).toBe('Support team');
  });

  it('finds the stored owner by id or name', () => {
    expect(findHandler(teams.teams, 't1')?.name).toBe('Product');
    expect(findHandler(teams.teams, 'Support')?.id).toBe('t2');
    expect(findHandler(teams.teams, undefined)).toBeUndefined();
    expect(findHandler(teams.teams, 'nope')).toBeUndefined();
  });

  it('lists leaders with their team under them and saves the pick', () => {
    const onSave = vi.fn();
    render(<HandlerPicker teams={teams} current="t1" busy={false} onCancel={vi.fn()} onSave={onSave} />);
    expect(screen.getByText('Sam')).toBeInTheDocument();
    expect(screen.getByText('Team leader, Product team')).toBeInTheDocument();
    expect(screen.getAllByTestId('plugin-handler-option')[0]).toBeChecked();
    fireEvent.click(screen.getAllByTestId('plugin-handler-option')[1]);
    fireEvent.click(screen.getByTestId('plugin-handler-save'));
    expect(onSave).toHaveBeenCalledWith('t2');
  });

  it('Cancel does not save', () => {
    const onSave = vi.fn();
    const onCancel = vi.fn();
    render(<HandlerPicker teams={teams} current="" busy={false} onCancel={onCancel} onSave={onSave} />);
    expect(screen.getByTestId('plugin-handler-nobody')).toBeChecked();
    fireEvent.click(screen.getByTestId('plugin-handler-cancel'));
    expect(onCancel).toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });
});
