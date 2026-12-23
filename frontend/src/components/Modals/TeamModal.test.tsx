import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { vi } from 'vitest';
import { TeamModal } from './TeamModal';

// Mock hooks
const mockTeamsData = [
  { id: 'team-alpha', name: 'Alpha Team', members: [], projectIds: [], createdAt: '', updatedAt: '' },
  { id: 'team-beta', name: 'Beta Team', members: [], projectIds: [], createdAt: '', updatedAt: '' },
];

vi.mock('../../hooks/useTeams', () => ({
  useTeams: () => ({ teams: mockTeamsData, loading: false, error: null, refresh: vi.fn() }),
}));

// State the hook and dialog mocks read, so a test can change it
const mocks = vi.hoisted(() => ({
  rolesLoading: false,
  showWarning: vi.fn(),
  roles: [
    { id: 'r1', name: 'tpm', displayName: 'Technical Product Manager', category: 'management', isDefault: true },
    { id: 'r2', name: 'fullstack-dev', displayName: 'Fullstack Developer', category: 'development', isDefault: true },
    { id: 'r3', name: 'qa', displayName: 'QA Engineer', category: 'quality', isDefault: false },
  ],
}));

vi.mock('../../hooks/useRoles', () => ({
  useRoles: () => ({ roles: mocks.roles, isLoading: mocks.rolesLoading }),
}));

vi.mock('../../hooks/useProjects', () => ({
  useProjects: () => ({
    projects: [
      { id: 'project-1', name: 'Frontend App', path: '/path/to/frontend' },
      { id: 'project-2', name: 'Backend API', path: '/path/to/backend' },
    ],
    isLoading: false,
  }),
}));

vi.mock('../../hooks/useSkills', () => ({
  useSkills: () => ({ skills: [], loading: false }),
}));

vi.mock('../../services/roles.service', () => ({
  rolesService: { getRole: vi.fn() },
}));

vi.mock('@crewly/ui/Dialog', () => ({
  useAlert: () => ({
    showWarning: mocks.showWarning,
    AlertComponent: () => null,
  }),
}));

vi.mock('../Hierarchy', () => ({
  HierarchyModeConfig: () => <div data-testid="hierarchy-config">Hierarchy Config</div>,
}));

// Test data
const mockTeam = {
  id: 'team-1',
  name: 'Development Team',
  projectPath: 'project-1',
  members: [
    {
      id: '1',
      name: 'John Doe',
      role: 'tpm',
      systemPrompt: 'Load from tpm-prompt.md'
    },
    {
      id: '2',
      name: 'Jane Smith',
      role: 'fullstack-dev',
      systemPrompt: 'Load from fullstack-dev-prompt.md'
    }
  ]
};

const defaultProps = {
  isOpen: true,
  onClose: vi.fn(),
  onSubmit: vi.fn()
};

describe('TeamModal Component', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.rolesLoading = false;
    const { rolesService } = await import('../../services/roles.service');
    // The modal caches role details; an empty answer would make it ask again on every render
    vi.mocked(rolesService.getRole).mockImplementation(async (name: string) => ({
      name,
      assignedSkills: [],
    }) as any);
    const { settingsService } = await import('../../services/settings.service');
    vi.spyOn(settingsService, 'getOllamaModels').mockResolvedValue({ reachable: false, models: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Render the modal and let its effects settle */
  const renderModal = async (props: Partial<React.ComponentProps<typeof TeamModal>> = {}) => {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<TeamModal {...defaultProps} {...props} />);
    });
    return view;
  };

  const nameInput = () => screen.getByLabelText('Team Name');
  const projectSelect = () => screen.getByLabelText('Assigned Project') as HTMLSelectElement;
  const createButton = () => screen.getByRole('button', { name: 'Create Team' });
  const saveButton = () => screen.getByRole('button', { name: 'Save Changes' });
  const memberNames = () =>
    screen.queryAllByLabelText('Agent Name').map((el) => (el as HTMLInputElement).value);
  const deleteButtons = () => screen.getAllByRole('button', { name: 'Delete Member' });
  const type = (element: HTMLElement, value: string) =>
    fireEvent.change(element, { target: { value } });
  const click = async (element: HTMLElement) => {
    await act(async () => {
      fireEvent.click(element);
    });
  };

  describe('Basic Rendering', () => {
    it('should render the dialog when isOpen is true', async () => {
      await renderModal();

      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(screen.getByText('Create New Team')).toBeInTheDocument();
    });

    it('should not render the dialog when isOpen is false', async () => {
      await renderModal({ isOpen: false });

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('should show "Edit Team" title when editing existing team', async () => {
      await renderModal({ team: mockTeam });

      expect(screen.getByText('Edit Team')).toBeInTheDocument();
    });
  });

  describe('Form Fields', () => {
    it('should render all form fields', async () => {
      await renderModal();

      expect(nameInput()).toBeInTheDocument();
      expect(projectSelect()).toBeInTheDocument();
      expect(screen.getByLabelText('Parent Team')).toBeInTheDocument();
      expect(screen.getByTestId('hierarchy-config')).toBeInTheDocument();
      expect(screen.queryByLabelText('Issue repo while paused')).not.toBeInTheDocument();
    });

    it('should populate form fields when editing team', async () => {
      await renderModal({ team: { ...mockTeam, issueRepo: 'owner/repo' } });

      expect(nameInput()).toHaveValue('Development Team');
      expect(projectSelect().value).toBe('project-1');
      expect(screen.getByLabelText('Issue repo while paused')).toHaveValue('owner/repo');
    });

    it('should handle form field changes', async () => {
      await renderModal();

      type(nameInput(), 'New Team Name');

      expect(nameInput()).toHaveValue('New Team Name');
    });
  });

  describe('Projects Dropdown', () => {
    it('should list the projects', async () => {
      await renderModal();

      const labels = Array.from(projectSelect().options).map((o) => o.textContent);
      expect(labels).toEqual(['No project assigned', 'Frontend App', 'Backend API']);
    });

    it('should handle project selection', async () => {
      await renderModal();

      type(projectSelect(), 'project-2');

      expect(projectSelect().value).toBe('project-2');
    });
  });

  describe('Team Members', () => {
    it('should initialize with the default roles for new teams', async () => {
      await renderModal();

      expect(memberNames()).toEqual(['Technical Product Manager', 'Fullstack Developer']);
    });

    it('should render existing members when editing team', async () => {
      await renderModal({ team: mockTeam });

      expect(memberNames()).toEqual(['John Doe', 'Jane Smith']);
    });

    it('should add a member when Add Team Member is clicked', async () => {
      await renderModal();

      await click(screen.getByRole('button', { name: 'Add Team Member' }));

      expect(memberNames()).toEqual([
        'Technical Product Manager',
        'Fullstack Developer',
        'Fullstack Developer',
      ]);
    });

    it('should remove the member whose Delete Member button is clicked', async () => {
      await renderModal();

      await click(deleteButtons()[0]);

      expect(memberNames()).toEqual(['Fullstack Developer']);
    });

    it('should not allow removing the last member', async () => {
      await renderModal();

      await click(deleteButtons()[0]);
      await click(deleteButtons()[0]);

      expect(memberNames()).toEqual(['Fullstack Developer']);
    });

    it('should handle member name change', async () => {
      await renderModal();

      type(screen.getAllByLabelText('Agent Name')[0], 'Updated Name');

      expect(memberNames()[0]).toBe('Updated Name');
    });

    it('should update the system prompt when a member role changes', async () => {
      const onSubmit = vi.fn();
      await renderModal({ onSubmit });

      await act(async () => {
        type(screen.getAllByLabelText('Role')[0], 'qa');
      });
      type(nameInput(), 'New Team');
      await click(createButton());

      expect(onSubmit.mock.calls[0][0].members[0]).toMatchObject({
        role: 'qa',
        systemPrompt: 'Load from qa-prompt.md',
      });
    });
  });

  describe('Unsaved edits in edit mode', () => {
    const roleSelect = () => screen.getAllByLabelText('Role')[0] as HTMLSelectElement;

    it('keeps them when a member switches to a role that is not loaded yet', async () => {
      const { rolesService } = await import('../../services/roles.service');
      await renderModal({ team: mockTeam });
      type(nameInput(), 'Renamed Team');
      await act(async () => {
        type(roleSelect(), 'qa');
      });

      expect(rolesService.getRole).toHaveBeenCalledWith('qa');
      expect(nameInput()).toHaveValue('Renamed Team');
      expect(roleSelect().value).toBe('qa');
    });

    it('keeps them when the same team is passed again with new data', async () => {
      const { rerender } = await renderModal({ team: mockTeam });
      type(nameInput(), 'Renamed Team');
      await act(async () => {
        rerender(<TeamModal isOpen onClose={vi.fn()} onSubmit={vi.fn()} team={{ ...mockTeam }} />);
      });

      expect(nameInput()).toHaveValue('Renamed Team');
    });

    it('loads the form again when a different team is passed', async () => {
      const { rerender } = await renderModal({ team: mockTeam });
      type(nameInput(), 'Renamed Team');
      await act(async () => {
        rerender(
          <TeamModal isOpen onClose={vi.fn()} onSubmit={vi.fn()} team={{ ...mockTeam, id: 'team-2', name: 'Other Team' }} />,
        );
      });

      expect(nameInput()).toHaveValue('Other Team');
    });
  });

  describe('Form Submission', () => {
    it('should disable submit button when team name is empty', async () => {
      await renderModal();

      expect(createButton()).toBeDisabled();
    });

    it('should enable submit button when team name is provided', async () => {
      await renderModal();

      type(nameInput(), 'New Team');

      expect(createButton()).toBeEnabled();
    });

    it('should keep submit disabled while roles are loading', async () => {
      mocks.rolesLoading = true;
      await renderModal();

      type(nameInput(), 'New Team');

      expect(createButton()).toBeDisabled();
    });

    it('should handle form submission for new team', async () => {
      const onSubmit = vi.fn();
      await renderModal({ onSubmit });

      type(nameInput(), 'New Team');
      await click(createButton());

      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'New Team',
          members: [
            expect.objectContaining({ role: 'tpm' }),
            expect.objectContaining({ role: 'fullstack-dev' }),
          ],
        })
      );
    });

    it('should handle form submission for team edit', async () => {
      const onSubmit = vi.fn();
      await renderModal({ team: mockTeam, onSubmit });

      await click(saveButton());

      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Development Team',
          projectIds: ['project-1'],
          issueRepo: '',
          members: [
            expect.objectContaining({ name: 'John Doe' }),
            expect.objectContaining({ name: 'Jane Smith' }),
          ],
        })
      );
    });

    it('should validate member names before submission', async () => {
      const onSubmit = vi.fn();
      await renderModal({ onSubmit });

      type(nameInput(), 'New Team');
      type(screen.getAllByLabelText('Agent Name')[0], '   ');
      await act(async () => {
        fireEvent.submit(nameInput().closest('form')!);
      });

      expect(mocks.showWarning).toHaveBeenCalledWith('All team members must have a name');
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('should handle submission error', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const onSubmit = vi.fn().mockRejectedValue(new Error('Submission failed'));
      await renderModal({ onSubmit });

      type(nameInput(), 'New Team');
      await click(createButton());

      expect(consoleSpy).toHaveBeenCalledWith('Error submitting team:', expect.any(Error));
      expect(createButton()).toBeEnabled();
    });
  });

  describe('Loading States', () => {
    it('should mark the submit button busy during submission', async () => {
      let finish!: () => void;
      const onSubmit = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
      await renderModal({ onSubmit });

      type(nameInput(), 'New Team');
      await click(createButton());

      expect(createButton()).toBeDisabled();

      await act(async () => {
        finish();
      });
      expect(createButton()).toBeEnabled();
    });
  });

  describe('Modal Controls', () => {
    it('should close from the header button', async () => {
      await renderModal();

      await click(screen.getByRole('button', { name: 'Close modal' }));

      expect(defaultProps.onClose).toHaveBeenCalledTimes(1);
    });

    it('should close from the Cancel button', async () => {
      await renderModal();

      await click(screen.getByRole('button', { name: 'Cancel' }));

      expect(defaultProps.onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('Data Processing', () => {
    it('should send the selected project id and path', async () => {
      const onSubmit = vi.fn();
      await renderModal({ onSubmit });

      type(nameInput(), 'New Team');
      type(projectSelect(), 'project-1');
      await click(createButton());

      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ projectIds: ['project-1'], projectPath: '/path/to/frontend' })
      );
    });

    it('should handle no project selection', async () => {
      const onSubmit = vi.fn();
      await renderModal({ onSubmit });

      type(nameInput(), 'New Team');
      await click(createButton());

      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ projectIds: [], projectPath: undefined })
      );
    });
  });

  describe('Edge Cases', () => {
    it('should not fill in default members for an existing team with none', async () => {
      await renderModal({ team: { ...mockTeam, members: [] } });

      expect(screen.getByText('Team Members')).toBeInTheDocument();
      expect(memberNames()).toEqual([]);
      expect(saveButton()).toBeDisabled();
    });

    it('should show an empty form without a team', async () => {
      await renderModal({ team: undefined });

      expect(screen.getByText('Create New Team')).toBeInTheDocument();
      expect(nameInput()).toHaveValue('');
    });
  });

  describe('Parent Team Dropdown', () => {
    it('should render Parent Team dropdown with all teams listed', async () => {
      await act(async () => {
        render(<TeamModal {...defaultProps} />);
      });

      const parentSelect = screen.getByLabelText('Parent Team') as HTMLSelectElement;
      expect(parentSelect).toBeInTheDocument();

      // Should have "None" option plus the two mock teams
      const options = parentSelect.querySelectorAll('option');
      expect(options).toHaveLength(3); // None + Alpha + Beta
      expect(options[0].textContent).toBe('None (Independent Team)');
      expect(options[1].textContent).toBe('Alpha Team');
      expect(options[2].textContent).toBe('Beta Team');
    });

    it('should default to no parent team selected', async () => {
      await act(async () => {
        render(<TeamModal {...defaultProps} />);
      });

      const parentSelect = screen.getByLabelText('Parent Team') as HTMLSelectElement;
      expect(parentSelect.value).toBe('');
    });

    it('should allow selecting a parent team', async () => {
      await act(async () => {
        render(<TeamModal {...defaultProps} />);
      });

      const parentSelect = screen.getByLabelText('Parent Team') as HTMLSelectElement;
      fireEvent.change(parentSelect, { target: { name: 'parentTeamId', value: 'team-alpha' } });
      expect(parentSelect.value).toBe('team-alpha');
    });

    it('should exclude current team from parent dropdown when editing', async () => {
      // Use a team with empty members to avoid fetchRoleDetails infinite loop
      const editTeam = {
        id: 'team-alpha',
        name: 'Alpha Edit',
        members: [],
        projectIds: [],
      };

      await act(async () => {
        render(<TeamModal {...defaultProps} team={editTeam} />);
      });

      const parentSelect = screen.getByLabelText('Parent Team') as HTMLSelectElement;
      const options = parentSelect.querySelectorAll('option');
      // Should exclude team-alpha (self) — only None + Beta
      expect(options).toHaveLength(2);
      expect(options[0].textContent).toBe('None (Independent Team)');
      expect(options[1].textContent).toBe('Beta Team');
    });

    it('should pre-select parent team when editing team with parentTeamId', async () => {
      const editTeam = {
        id: 'team-1',
        name: 'Test',
        members: [],
        projectIds: [],
        parentTeamId: 'team-beta',
      };

      await act(async () => {
        render(<TeamModal {...defaultProps} team={editTeam} />);
      });

      const parentSelect = screen.getByLabelText('Parent Team') as HTMLSelectElement;
      expect(parentSelect.value).toBe('team-beta');
    });

    it('should include parentTeamId in submit data when parent is selected', async () => {
      const onSubmit = vi.fn();
      // Provide a team with a member (no role to avoid fetchRoleDetails loop)
      const teamWithMember = {
        id: 'team-1',
        name: 'Child Team',
        members: [{ id: '1', name: 'Agent', role: '', systemPrompt: '', runtimeType: 'claude-code' }],
        projectIds: [],
      };

      await act(async () => {
        render(<TeamModal {...defaultProps} onSubmit={onSubmit} team={teamWithMember} />);
      });

      // Select parent team
      const parentSelect = screen.getByLabelText('Parent Team');
      fireEvent.change(parentSelect, { target: { name: 'parentTeamId', value: 'team-alpha' } });

      // Submit the form
      const form = parentSelect.closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(onSubmit).toHaveBeenCalledWith(
          expect.objectContaining({
            parentTeamId: 'team-alpha',
          })
        );
      });
    });

    it('should send null parentTeamId when no parent selected', async () => {
      const onSubmit = vi.fn();
      const teamWithMember = {
        id: 'team-1',
        name: 'Independent Team',
        members: [{ id: '1', name: 'Agent', role: '', systemPrompt: '', runtimeType: 'claude-code' }],
        projectIds: [],
      };

      await act(async () => {
        render(<TeamModal {...defaultProps} onSubmit={onSubmit} team={teamWithMember} />);
      });

      // Submit without selecting parent
      const form = screen.getByLabelText('Parent Team').closest('form');
      await act(async () => {
        fireEvent.submit(form!);
      });

      await waitFor(() => {
        expect(onSubmit).toHaveBeenCalledWith(
          expect.objectContaining({
            parentTeamId: null,
          })
        );
      });
    });

    it('should allow clearing parent team selection', async () => {
      const editTeam = {
        id: 'team-1',
        name: 'Test',
        members: [],
        projectIds: [],
        parentTeamId: 'team-beta',
      };

      await act(async () => {
        render(<TeamModal {...defaultProps} team={editTeam} />);
      });

      const parentSelect = screen.getByLabelText('Parent Team') as HTMLSelectElement;
      expect(parentSelect.value).toBe('team-beta');

      // Clear selection
      fireEvent.change(parentSelect, { target: { name: 'parentTeamId', value: '' } });
      expect(parentSelect.value).toBe('');
    });
  });

  describe('Runtime selector (#306)', () => {
    it('should offer OpenCode CLI in the member runtime selector (#306)', async () => {
      // Adding a member fetches its role details; resolve to a real role so the
      // details cache short-circuits instead of re-fetching on every render.
      const { rolesService } = await import('../../services/roles.service');
      vi.mocked(rolesService.getRole).mockResolvedValue({
        name: 'fullstack-dev',
        prompt: 'Fullstack developer prompt',
        assignedSkills: [],
      } as any);

      let view: ReturnType<typeof render> | undefined;
      await act(async () => {
        view = render(<TeamModal {...defaultProps} />);
      });

      // A new team starts with no members; add one to render the per-member runtime selector.
      await act(async () => {
        fireEvent.click(screen.getByText('Add Team Member'));
      });

      const runtimeSelect = await waitFor(() => {
        const el = document.getElementById('runtime-type-0') as HTMLSelectElement | null;
        expect(el).not.toBeNull();
        return el as HTMLSelectElement;
      });
      const values = Array.from(runtimeSelect.querySelectorAll('option')).map((o) => o.value);
      // Antigravity CLI replaces the retired Gemini CLI for new members.
      expect(values).toEqual(['claude-code', 'codex-cli', 'antigravity-cli', 'opencode-cli', 'crewly-agent']);
      const opencodeOption = runtimeSelect.querySelector('option[value="opencode-cli"]');
      expect(opencodeOption?.textContent).toBe('OpenCode CLI');
      expect(runtimeSelect.querySelector('option[value="antigravity-cli"]')?.textContent).toBe('Antigravity CLI');

      // Tear down explicitly so the role-details effect cannot keep running into the next test.
      await act(async () => {
        view?.unmount();
      });
      vi.mocked(rolesService.getRole).mockReset();
    });

    it('does not offer a local model without tool support and warns when one is typed', async () => {
      const { rolesService } = await import('../../services/roles.service');
      vi.mocked(rolesService.getRole).mockResolvedValue({
        name: 'fullstack-dev',
        prompt: 'Fullstack developer prompt',
        assignedSkills: [],
      } as any);
      const { settingsService } = await import('../../services/settings.service');
      vi.spyOn(settingsService, 'getOllamaModels').mockResolvedValue({
        reachable: true,
        models: [
          { id: 'ollama/llama3:latest', name: 'llama3:latest', capabilities: ['completion'] },
          { id: 'ollama/qwen2.5:7b', name: 'qwen2.5:7b', capabilities: ['completion', 'tools'] },
        ],
      });

      let view: ReturnType<typeof render> | undefined;
      await act(async () => {
        view = render(<TeamModal {...defaultProps} />);
      });
      await act(async () => {
        fireEvent.click(screen.getByText('Add Team Member'));
      });
      const runtimeSelect = await waitFor(() => {
        const el = document.getElementById('runtime-type-0') as HTMLSelectElement | null;
        expect(el).not.toBeNull();
        return el as HTMLSelectElement;
      });
      await act(async () => {
        fireEvent.change(runtimeSelect, { target: { value: 'crewly-agent' } });
      });

      const list = document.getElementById('crewly-agent-models-0') as HTMLElement;
      const values = Array.from(list.querySelectorAll('option')).map((o) => o.getAttribute('value'));
      expect(values).toContain('ollama/qwen2.5:7b');
      expect(values).not.toContain('ollama/llama3:latest');

      const input = document.querySelector(`input[list="crewly-agent-models-0"]`) as HTMLInputElement;
      await act(async () => {
        fireEvent.change(input, { target: { value: 'ollama/llama3' } });
      });
      expect(screen.getByRole('alert')).toHaveTextContent('cannot run an agent');

      await act(async () => {
        view?.unmount();
      });
      vi.mocked(rolesService.getRole).mockReset();
    });
  });

  describe('a team with no members', () => {
    it('can add members to a team that has none yet, each with its own id', async () => {
      await act(async () => {
        render(<TeamModal {...defaultProps} team={{ ...mockTeam, members: [] }} />);
      });
      // The name fields only: the role picker shows the same words.
      const added = () => memberNames().filter((name) => name === 'Fullstack Developer');
      expect(added().length).toBe(0);

      for (let i = 0; i < 3; i += 1) fireEvent.click(screen.getByText('Add Team Member'));
      expect(added().length).toBe(3);

      // Members that shared an id would disappear together.
      const removeButtons = screen.getAllByRole('button', { name: 'Delete Member' });
      fireEvent.click(removeButtons[removeButtons.length - 1]);
      expect(added().length).toBe(2);
    });
  });
});
