/**
 * Settings Service
 *
 * API client for settings management endpoints.
 *
 * @module services/settings.service
 */

import axios from 'axios';
import {
  CrewlySettings,
  UpdateSettingsInput,
  SettingsValidationResult,
} from '../types/settings.types';
import { ApiResponse } from '../types';

/** Base URL for settings API */
const SETTINGS_API_BASE = '/api/settings';

/** Discovered local/LAN Ollama model metadata. */
export interface OllamaModelInfo {
  id: string;
  name: string;
  size?: number;
  capabilities?: string[];
}

/** Response payload from GET /api/settings/ollama-models. */
export interface OllamaModelsResponse {
  baseUrl: string;
  reachable: boolean;
  models: OllamaModelInfo[];
  error?: string;
}

/**
 * Settings service for managing application settings via API
 */
class SettingsService {
  /**
   * Get current settings
   *
   * @returns Promise resolving to current settings
   * @throws Error if request fails
   */
  async getSettings(): Promise<CrewlySettings> {
    const response = await axios.get<ApiResponse<CrewlySettings>>(SETTINGS_API_BASE);
    if (!response.data.success || !response.data.data) {
      throw new Error(response.data.error || 'Failed to get settings');
    }
    return response.data.data;
  }

  /**
   * Update settings (partial update supported)
   *
   * @param input - Settings to update
   * @returns Promise resolving to updated settings
   * @throws Error if validation fails or request fails
   */
  async updateSettings(input: UpdateSettingsInput): Promise<CrewlySettings> {
    const response = await axios.put<ApiResponse<CrewlySettings>>(SETTINGS_API_BASE, input);
    if (!response.data.success || !response.data.data) {
      throw new Error(response.data.error || 'Failed to update settings');
    }
    return response.data.data;
  }

  /**
   * Validate settings without saving
   *
   * @param input - Settings to validate
   * @returns Promise resolving to validation result
   * @throws Error if request fails
   */
  async validateSettings(input: UpdateSettingsInput): Promise<SettingsValidationResult> {
    const response = await axios.post<ApiResponse<SettingsValidationResult>>(
      `${SETTINGS_API_BASE}/validate`,
      input
    );
    if (!response.data.success || !response.data.data) {
      throw new Error(response.data.error || 'Failed to validate settings');
    }
    return response.data.data;
  }

  /**
   * Reset all settings to defaults
   *
   * @returns Promise resolving to default settings
   * @throws Error if request fails
   */
  async resetSettings(): Promise<CrewlySettings> {
    const response = await axios.post<ApiResponse<CrewlySettings>>(
      `${SETTINGS_API_BASE}/reset`
    );
    if (!response.data.success || !response.data.data) {
      throw new Error(response.data.error || 'Failed to reset settings');
    }
    return response.data.data;
  }

  /**
   * Reset a specific settings section to defaults
   *
   * @param section - Settings section to reset
   * @returns Promise resolving to updated settings
   * @throws Error if request fails
   */
  async resetSection(section: keyof CrewlySettings): Promise<CrewlySettings> {
    const response = await axios.post<ApiResponse<CrewlySettings>>(
      `${SETTINGS_API_BASE}/reset/${section}`
    );
    if (!response.data.success || !response.data.data) {
      throw new Error(response.data.error || 'Failed to reset section');
    }
    return response.data.data;
  }

  /**
   * Export settings as downloadable JSON
   *
   * @returns Promise resolving to settings object
   * @throws Error if request fails
   */
  async exportSettings(): Promise<CrewlySettings> {
    const response = await axios.post<CrewlySettings>(`${SETTINGS_API_BASE}/export`);
    return response.data;
  }

  /**
   * Import settings from JSON
   *
   * @param settings - Settings to import
   * @returns Promise resolving to imported settings
   * @throws Error if validation fails or request fails
   */
  /**
   * Test if an API key is valid
   *
   * @param provider - API provider (gemini, anthropic, openai)
   * @param key - API key to test
   * @returns Promise resolving to test result
   */
  async testApiKey(provider: string, key: string, baseUrl?: string): Promise<{ valid: boolean; error?: string }> {
    const response = await axios.post<ApiResponse<{ valid: boolean; error?: string }>>(
      `${SETTINGS_API_BASE}/test-api-key`,
      baseUrl ? { provider, key, baseUrl } : { provider, key }
    );
    if (!response.data.success || !response.data.data) {
      throw new Error(response.data.error || 'Failed to test API key');
    }
    return response.data.data;
  }

  /**
   * Discover models installed on the configured (or overridden) Ollama server.
   *
   * @param baseUrl - Optional Ollama base URL to probe before saving
   * @returns Reachability flag and list of `ollama/<model>` entries
   */
  async getOllamaModels(baseUrl?: string): Promise<OllamaModelsResponse> {
    const response = await axios.get<ApiResponse<OllamaModelsResponse>>(
      `${SETTINGS_API_BASE}/ollama-models`,
      baseUrl ? { params: { baseUrl } } : undefined,
    );
    if (!response.data.success || !response.data.data) {
      throw new Error(response.data.error || 'Failed to discover Ollama models');
    }
    return response.data.data;
  }

  async importSettings(settings: CrewlySettings): Promise<CrewlySettings> {
    const response = await axios.post<ApiResponse<CrewlySettings>>(
      `${SETTINGS_API_BASE}/import`,
      settings
    );
    if (!response.data.success || !response.data.data) {
      throw new Error(response.data.error || 'Failed to import settings');
    }
    return response.data.data;
  }
}

/** Singleton instance */
export const settingsService = new SettingsService();

export default settingsService;
