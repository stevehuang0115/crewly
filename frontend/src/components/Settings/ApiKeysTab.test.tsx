/**
 * Tests for ApiKeysTab Component
 *
 * @module components/Settings/ApiKeysTab.test
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ApiKeysTab } from './ApiKeysTab';
import { settingsService } from '../../services/settings.service';

// Mock useSettings hook
const mockUpdateSettings = vi.fn().mockResolvedValue({});
const mockUseSettings = vi.fn().mockReturnValue({
  settings: {
    general: { defaultRuntime: 'claude-code' as const },
    chat: {},
    skills: {},
    apiKeys: {
      global: {},
      runtimeOverrides: {},
      skillOverrides: {},
    },
  },
  updateSettings: mockUpdateSettings,
  isLoading: false,
  error: null,
});

vi.mock('../../hooks/useSettings', () => ({
  useSettings: () => mockUseSettings(),
}));

// Mock settings service
vi.mock('../../services/settings.service', () => ({
  settingsService: {
    testApiKey: vi.fn().mockResolvedValue({ valid: true }),
    getOllamaModels: vi.fn().mockResolvedValue({
      reachable: true,
      models: [
        { id: 'ollama/llama3:latest', name: 'llama3:latest', capabilities: ['completion'] },
        { id: 'ollama/qwen2.5:7b', name: 'qwen2.5:7b', capabilities: ['completion', 'tools'] },
      ],
    }),
  },
}));

vi.mock('./KeySyncCard', () => ({ KeySyncCard: () => <div data-testid="keysync-card-stub" /> }));

describe('ApiKeysTab', () => {
  it('mounts the Key sync card', () => {
    render(<ApiKeysTab />);
    expect(screen.getByTestId('keysync-card-stub')).toBeInTheDocument();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockUseSettings.mockReturnValue({
      settings: {
        general: { defaultRuntime: 'claude-code' as const },
        chat: {},
        skills: {},
        apiKeys: {
          global: {},
          runtimeOverrides: {},
          skillOverrides: {},
        },
      },
      updateSettings: mockUpdateSettings,
      isLoading: false,
      error: null,
    });
  });

  it('should render the API Keys heading', () => {
    render(<ApiKeysTab />);
    expect(screen.getByText('API Keys')).toBeInTheDocument();
  });

  it('should render global key sections for all providers', () => {
    render(<ApiKeysTab />);
    expect(screen.getByText('Google Gemini')).toBeInTheDocument();
    expect(screen.getByText('Anthropic')).toBeInTheDocument();
    expect(screen.getByText('OpenAI')).toBeInTheDocument();
    expect(screen.getByText('DeepSeek')).toBeInTheDocument();
  });

  it('should render runtime override sections', () => {
    render(<ApiKeysTab />);
    expect(screen.getByText('Runtime overrides')).toBeInTheDocument();
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
    expect(screen.getByText('Gemini CLI')).toBeInTheDocument();
    expect(screen.getByText('Codex CLI')).toBeInTheDocument();
    expect(screen.getByText('Crewly Agent')).toBeInTheDocument();
  });

  it('should show loading state', () => {
    mockUseSettings.mockReturnValue({
      settings: null,
      updateSettings: mockUpdateSettings,
      isLoading: true,
      error: null,
    });
    render(<ApiKeysTab />);
    expect(screen.getByText('Loading settings...')).toBeInTheDocument();
  });

  it('should show error state', () => {
    mockUseSettings.mockReturnValue({
      settings: null,
      updateSettings: mockUpdateSettings,
      isLoading: false,
      error: 'Failed to load settings',
    });
    render(<ApiKeysTab />);
    expect(screen.getByText('Failed to load settings')).toBeInTheDocument();
  });

  it('should render save button', () => {
    render(<ApiKeysTab />);
    expect(screen.getByText('Save changes')).toBeInTheDocument();
  });

  it('should render test buttons for each provider', () => {
    render(<ApiKeysTab />);
    const testButtons = screen.getAllByText('Test');
    expect(testButtons.length).toBe(9); // One per global provider (4 built-in + qwen, kimi, glm, minimax, openrouter)
  });

  it('should show env var hints', () => {
    render(<ApiKeysTab />);
    expect(screen.getByText('GOOGLE_GENERATIVE_AI_API_KEY')).toBeInTheDocument();
    expect(screen.getByText('ANTHROPIC_API_KEY')).toBeInTheDocument();
    expect(screen.getByText('OPENAI_API_KEY')).toBeInTheDocument();
    expect(screen.getByText('DEEPSEEK_API_KEY')).toBeInTheDocument();
  });

  it('should render with existing global keys', () => {
    mockUseSettings.mockReturnValue({
      settings: {
        general: { defaultRuntime: 'claude-code' as const },
        chat: {},
        skills: {},
        apiKeys: {
          global: { gemini: '••••••••1234' },
          runtimeOverrides: {},
          skillOverrides: {},
        },
      },
      updateSettings: mockUpdateSettings,
      isLoading: false,
      error: null,
    });
    render(<ApiKeysTab />);
    // Should show "Saved" status for configured key
    expect(screen.getByText('Saved')).toBeInTheDocument();
  });

  it('should show "Not set" for unconfigured keys', () => {
    render(<ApiKeysTab />);
    const notSetElements = screen.getAllByText('Not set');
    expect(notSetElements.length).toBe(9);
  });

  it('should accept input on the DeepSeek global key field', () => {
    render(<ApiKeysTab />);
    const input = screen.getByPlaceholderText('Enter DEEPSEEK_API_KEY') as HTMLInputElement;
    expect(input).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'sk-deepseek-test-1234' } });
    expect(input.value).toBe('sk-deepseek-test-1234');
  });

  it('should render saved DeepSeek global key', async () => {
    mockUseSettings.mockReturnValue({
      settings: {
        general: { defaultRuntime: 'claude-code' as const },
        chat: {},
        skills: {},
        apiKeys: {
          global: { deepseek: '••••••••wxyz' },
          runtimeOverrides: {},
          skillOverrides: {},
        },
      },
      updateSettings: mockUpdateSettings,
      isLoading: false,
      error: null,
    });
    render(<ApiKeysTab />);
    // Three providers (gemini/anthropic/openai) report "Not set"; deepseek reports "Saved".
    await waitFor(() => {
      expect(screen.getByText('Saved')).toBeInTheDocument();
      expect(screen.getAllByText('Not set').length).toBe(8);
    });
  });

  it('keeps runtime overrides in a collapsed Advanced section', () => {
    render(<ApiKeysTab />);
    const toggle = screen.getByTestId('api-keys-advanced').querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/all runtimes use the global keys/)).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Runtime overrides')).toBeVisible();
  });

  it('summarises a runtime with its own key', () => {
    mockUseSettings.mockReturnValue({
      settings: {
        general: { defaultRuntime: 'claude-code' as const },
        chat: {},
        skills: {},
        apiKeys: {
          global: {},
          runtimeOverrides: { 'claude-code': { anthropic: { source: 'custom', key: '••••abcd' } } },
          skillOverrides: {},
        },
      },
      updateSettings: mockUpdateSettings,
      isLoading: false,
      error: null,
    });
    render(<ApiKeysTab />);
    expect(screen.getByText(/1 with their own key/)).toBeInTheDocument();
    expect(screen.getByText('Own key: Anthropic')).toBeInTheDocument();
  });
  it('marks discovered models without tool support after Test & Discover', async () => {
    render(<ApiKeysTab />);
    fireEvent.click(screen.getByText('Local Models (Ollama)'));
    fireEvent.click(screen.getByRole('button', { name: /Test & Discover/ }));

    const noTools = await screen.findByText(/ollama\/llama3:latest/);
    expect(noTools).toHaveTextContent('(no tool support)');
    expect(screen.getByText('ollama/qwen2.5:7b')).not.toHaveTextContent('no tool support');
    expect(screen.getByText(/cannot run an agent/)).toBeInTheDocument();
  });

  describe('editing a saved (masked) key (#1024)', () => {
    beforeEach(() => {
      mockUseSettings.mockReturnValue({
        settings: {
          general: { defaultRuntime: 'claude-code' as const },
          chat: {},
          skills: {},
          apiKeys: {
            global: { openai: '••••••••abcd' },
            runtimeOverrides: {},
            skillOverrides: {},
          },
        },
        updateSettings: mockUpdateSettings,
        isLoading: false,
        error: null,
      });
    });

    it('shows no hint for an untouched saved key', () => {
      render(<ApiKeysTab />);
      expect(screen.queryByTestId('masked-key-hint-global-openai')).not.toBeInTheDocument();
    });

    it('tells the owner to clear and retype when they type after the dots', () => {
      render(<ApiKeysTab />);
      const input = screen.getByPlaceholderText('Enter OPENAI_API_KEY') as HTMLInputElement;
      fireEvent.change(input, { target: { value: '••••••••abcdsk-new' } });
      expect(screen.getByTestId('masked-key-hint-global-openai')).toHaveTextContent(/Clear the field, then paste the whole new key/);
    });

    it('drops the hint once the field holds a real key', () => {
      render(<ApiKeysTab />);
      const input = screen.getByPlaceholderText('Enter OPENAI_API_KEY') as HTMLInputElement;
      fireEvent.change(input, { target: { value: '••••••••abcdx' } });
      fireEvent.change(input, { target: { value: 'sk-new-key' } });
      expect(screen.queryByTestId('masked-key-hint-global-openai')).not.toBeInTheDocument();
    });
  });

  describe('hosted open-model providers', () => {
    it('shows a Base URL field for each of the five and none for deepseek', () => {
      render(<ApiKeysTab />);
      for (const p of ['qwen', 'kimi', 'glm', 'minimax', 'openrouter']) {
        expect(document.getElementById(`base-url-${p}`)).not.toBeNull();
      }
      expect(document.getElementById('base-url-deepseek')).toBeNull();
      expect(screen.getByText('KIMI_API_KEY')).toBeInTheDocument();
    });

    it('sends the typed base URL with the connection test', async () => {
      render(<ApiKeysTab />);
      fireEvent.change(document.getElementById('base-url-qwen') as HTMLInputElement, {
        target: { value: ' https://ws.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1 ' },
      });
      fireEvent.change(screen.getByPlaceholderText('Enter QWEN_API_KEY'), { target: { value: 'sk-test-qwen' } });
      const row = screen.getByTestId('api-key-row-qwen');
      fireEvent.click(row.querySelector('button:not([aria-label])') as HTMLButtonElement);
      await waitFor(() => {
        expect(settingsService.testApiKey).toHaveBeenCalledWith(
          'qwen',
          'sk-test-qwen',
          'https://ws.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        );
      });
    });

    it('saves non-empty base URLs under general.compatibleBaseUrls', async () => {
      render(<ApiKeysTab />);
      fireEvent.change(document.getElementById('base-url-kimi') as HTMLInputElement, {
        target: { value: 'https://api.moonshot.ai/v1' },
      });
      fireEvent.click(screen.getByText('Save changes'));
      await waitFor(() => expect(mockUpdateSettings).toHaveBeenCalled());
      const payload = mockUpdateSettings.mock.calls[0][0];
      expect(payload.general.compatibleBaseUrls).toEqual({ kimi: 'https://api.moonshot.ai/v1' });
    });
  });
});
