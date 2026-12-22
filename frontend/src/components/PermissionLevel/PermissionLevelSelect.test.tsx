import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { PermissionLevelSelect } from './PermissionLevelSelect';
import { permissionLevelLabel, runtimeSupportsAsking } from './permission-level';

describe('PermissionLevelSelect', () => {
  it('offers the three levels and an inherit option when one is named', () => {
    render(<PermissionLevelSelect value="" onChange={() => {}} inheritLabel="Follow the team" />);
    const options = screen.getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Follow the team', 'Works on its own', 'Asks before risky actions', 'Asks before every step']);
  });

  it('offers no inherit option when none is named', () => {
    render(<PermissionLevelSelect value="full" onChange={() => {}} />);
    expect(screen.getAllByRole('option')).toHaveLength(3);
  });

  it('says what the chosen level means', () => {
    render(<PermissionLevelSelect value="ask-risky" onChange={() => {}} />);
    expect(screen.getByTestId('permission-level-hint').textContent).toContain('pushing code');
  });

  it('reports the new level', () => {
    const onChange = vi.fn();
    render(<PermissionLevelSelect value="full" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Permission level'), { target: { value: 'ask-all' } });
    expect(onChange).toHaveBeenCalledWith('ask-all');
  });

  it('labels levels and knows which runtimes can ask', () => {
    expect(permissionLevelLabel('ask-all')).toBe('Asks before every step');
    expect(permissionLevelLabel(undefined)).toBe('');
    expect(runtimeSupportsAsking('claude-code')).toBe(true);
    expect(runtimeSupportsAsking('codex-cli')).toBe(false);
  });
});
