/**
 * AgentDetailModal tests — view/edit an agent's runtime, model and skills.
 *
 * @module components/TeamDetail/AgentDetailModal.test
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AgentDetailModal } from './AgentDetailModal';
import { rolesService } from '../../services/roles.service';
import { settingsService } from '../../services/settings.service';
import type { TeamMember } from '../../types';
import type { RoleWithPrompt } from '../../types/role.types';

vi.mock('../../services/roles.service', () => ({
  rolesService: { getRole: vi.fn() },
}));
// The array is stable, as the real hook's state is: a new one per render makes the
// modal's skill effect loop once the role has loaded.
const skillsMock = vi.hoisted(() => ({ skills: [{ id: 'code-review', name: 'Code Review' }] }));
vi.mock('../../hooks/useSkills', () => ({
  useSkills: () => skillsMock,
}));
vi.mock('../../hooks/usePeople', () => ({
  usePeople: () => ({
    people: [
      { id: 'UOWN', name: 'Ina', role: 'owner', source: 'owner', createdAt: '', updatedAt: '' },
      { id: 'UINFO', name: 'Info', role: 'member', source: 'auto', createdAt: '', updatedAt: '' },
    ],
  }),
}));
vi.mock('../TeamBuilder/ExpertSelector', () => ({
  ExpertSelector: ({ onChange }: { onChange: (id: string | undefined) => void }) => (
    <button type="button" data-testid="expert-selector" onClick={() => onChange(undefined)}>No expert</button>
  ),
}));

const member: TeamMember = {
  id: 'm1',
  name: 'Ava',
  sessionName: 'ava',
  role: 'developer',
  systemPrompt: '',
  agentStatus: 'inactive',
  workingStatus: 'idle',
  runtimeType: 'codex-cli',
  createdAt: '',
  updatedAt: '',
};

const developerRole: RoleWithPrompt = {
  id: 'developer',
  name: 'developer',
  displayName: 'Developer',
  description: 'Writes code',
  category: 'development',
  systemPromptFile: 'developer-prompt.md',
  systemPromptContent: '',
  assignedSkills: ['code-review'],
  isDefault: false,
  isHidden: false,
  isBuiltin: true,
  createdAt: '',
  updatedAt: '',
};

describe('AgentDetailModal', () => {
  beforeEach(() => {
    vi.mocked(rolesService.getRole).mockResolvedValue(developerRole);
  });

  it('shows role details and resolved skill names', async () => {
    render(<AgentDetailModal member={member} onClose={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'Ava' })).toBeInTheDocument();
    expect(await screen.findByText('Developer')).toBeInTheDocument();
    expect(await screen.findByText('Code Review')).toBeInTheDocument();
    expect(screen.getByText('Codex CLI')).toBeInTheDocument();
  });

  it('does not offer a model without tool support and warns when one is typed', async () => {
    const spy = vi.spyOn(settingsService, 'getOllamaModels').mockResolvedValue({
      reachable: true,
      models: [
        { id: 'ollama/llama3:latest', name: 'llama3:latest', capabilities: ['completion'] },
        { id: 'ollama/qwen2.5:7b', name: 'qwen2.5:7b', capabilities: ['completion', 'tools'] },
      ],
    });
    render(<AgentDetailModal member={{ ...member, runtimeType: 'crewly-agent' }} onClose={vi.fn()} isEditable onSave={vi.fn()} />);

    const options = () =>
      Array.from(document.querySelectorAll('#crewly-agent-models-detail option')).map((o) => o.getAttribute('value'));
    await waitFor(() => expect(options()).toContain('ollama/qwen2.5:7b'));
    expect(options()).not.toContain('ollama/llama3:latest');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('AI Model'), { target: { value: 'ollama/llama3' } });
    expect(screen.getByRole('alert')).toHaveTextContent('cannot run an agent');
    spy.mockRestore();
  });

  it('closes from the Close button in read-only mode', () => {
    const onClose = vi.fn();
    render(<AgentDetailModal member={member} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('saves edited runtime and model in edit mode', async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    render(<AgentDetailModal member={member} onClose={onClose} isEditable onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('Runtime'), { target: { value: 'claude-code' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: ' opus ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith('m1', expect.objectContaining({ runtimeType: 'claude-code', modelId: 'opus' })),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it('sends an empty expertId when the expert is removed, so the removal is saved', async () => {
    const onSave = vi.fn();
    render(<AgentDetailModal member={{ ...member, expertId: 'architect' }} onClose={vi.fn()} isEditable onSave={onSave} />);
    fireEvent.click(screen.getByTestId('expert-selector'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('m1', expect.objectContaining({ expertId: '' })));
  });

  it('offers Antigravity CLI and hides the retired Gemini CLI for a member not on it', () => {
    render(<AgentDetailModal member={member} onClose={vi.fn()} isEditable onSave={vi.fn()} />);
    const select = screen.getByLabelText('Runtime') as HTMLSelectElement;
    const values = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(values).toContain('antigravity-cli');
    expect(values).not.toContain('gemini-cli');
  });

  it('keeps Gemini CLI for a member already on it, labelled "(enterprise only)"', () => {
    const geminiMember = { ...member, runtimeType: 'gemini-cli' as const };
    const { unmount } = render(<AgentDetailModal member={geminiMember} onClose={vi.fn()} isEditable onSave={vi.fn()} />);
    const select = screen.getByLabelText('Runtime') as HTMLSelectElement;
    expect(select.value).toBe('gemini-cli');
    expect(select.querySelector('option[value="gemini-cli"]')?.textContent).toBe('Gemini CLI (enterprise only)');
    unmount();
    render(<AgentDetailModal member={geminiMember} onClose={vi.fn()} />);
    expect(screen.getByText('Gemini CLI (enterprise only)')).toBeInTheDocument();
  });

  it('shows who a dedicated agent works for, read-only', () => {
    render(<AgentDetailModal member={{ ...member, dedicatedTo: 'UINFO' }} onClose={vi.fn()} />);
    expect(screen.getByText('Info')).toBeInTheDocument();
  });

  it('dedicates an agent to a person and back to shared; sends it only when changed', async () => {
    const onSave = vi.fn();
    const { unmount } = render(<AgentDetailModal member={member} onClose={vi.fn()} isEditable onSave={onSave} />);
    expect(screen.getByLabelText('Works for')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][1]).not.toHaveProperty('dedicatedTo');
    unmount();

    onSave.mockClear();
    const view = render(<AgentDetailModal member={member} onClose={vi.fn()} isEditable onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('Works for'), { target: { value: 'UINFO' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('m1', expect.objectContaining({ dedicatedTo: 'UINFO' })));
    view.unmount();

    onSave.mockClear();
    render(<AgentDetailModal member={{ ...member, dedicatedTo: 'UINFO' }} onClose={vi.fn()} isEditable onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('Works for'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('m1', expect.objectContaining({ dedicatedTo: '' })));
  });
});
