/**
 * PluginSettingsPanel: a plugin's settings form and its editable prompts.
 *
 * The form is built from the plugin's settings schema. Prompts show whether
 * they are the default or edited, and can be edited or reset.
 *
 * @module components/Marketplace/PluginSettingsPanel
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Button, LoadingSpinner, StatusLabel } from '@crewly/ui';
import { ConfirmDialog } from '@crewly/ui/ConfirmDialog';
import {
  fetchPluginPrompts,
  fetchPluginSettings,
  resetPluginPrompt,
  savePluginPrompt,
  savePluginSettings,
  type PluginPromptStatus,
  type PluginSettingValue,
  type PluginSettingsView,
} from '../../services/crewly-plugin.service';

/** Props for {@link PluginSettingsPanel}. */
export interface PluginSettingsPanelProps {
  /** Plugin id */
  pluginId: string;
  /** Called with a message when something saved or failed */
  onNotice: (message: string, kind: 'success' | 'error') => void;
}

/**
 * Settings form plus prompts of one installed plugin.
 *
 * @param props - {@link PluginSettingsPanelProps}
 * @returns The two cards
 */
export const PluginSettingsPanel: React.FC<PluginSettingsPanelProps> = ({ pluginId, onNotice }) => {
  const [settings, setSettings] = useState<PluginSettingsView | null>(null);
  const [draft, setDraft] = useState<Record<string, PluginSettingValue>>({});
  const [prompts, setPrompts] = useState<PluginPromptStatus[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [resetting, setResetting] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const [s, p] = await Promise.all([fetchPluginSettings(pluginId), fetchPluginPrompts(pluginId)]);
      setSettings(s);
      setDraft(s.values);
      setPrompts(p);
    } catch (err) {
      onNotice(err instanceof Error ? err.message : 'Could not load settings', 'error');
    }
  }, [pluginId, onNotice]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!settings) return <LoadingSpinner />;
  const props = settings.schema?.properties ?? {};
  const keys = Object.keys(props);

  const save = async (values: Record<string, PluginSettingValue>) => {
    setSaving(true);
    try {
      const stored = await savePluginSettings(pluginId, values);
      setSettings((s0) => (s0 ? { ...s0, values: stored } : s0));
      setDraft(stored);
      onNotice('Settings saved', 'success');
    } catch (err) {
      onNotice(err instanceof Error ? err.message : 'Could not save settings', 'error');
    } finally {
      setSaving(false);
    }
  };

  const savePrompt = async (name: string) => {
    try {
      const out = await savePluginPrompt(pluginId, name, editText);
      setPrompts((all) => all.map((p) => (p.name === name ? out : p)));
      setEditing(null);
      onNotice('Prompt saved', 'success');
    } catch (err) {
      onNotice(err instanceof Error ? err.message : 'Could not save the prompt', 'error');
    }
  };

  const resetPrompt = async (name: string) => {
    setResetting(null);
    try {
      const out = await resetPluginPrompt(pluginId, name);
      setPrompts((all) => all.map((p) => (p.name === name ? out : p)));
      setEditing(null);
      onNotice('Prompt back to the default', 'success');
    } catch (err) {
      onNotice(err instanceof Error ? err.message : 'Could not reset the prompt', 'error');
    }
  };

  return (
    <>
      {keys.length > 0 && (
        <section className="mb-4 rounded-lg border border-border-soft p-4" data-testid="plugin-settings">
          <h2 className="mb-3 text-[15px] font-semibold text-text">Settings</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {keys.map((key) => {
              const prop = props[key];
              const value = draft[key];
              const set = (v: PluginSettingValue) => setDraft((d) => ({ ...d, [key]: v }));
              return (
                <label key={key} className="block text-[13px]">
                  <span className="mb-1 block font-medium text-text">{key}</span>
                  {prop.type === 'boolean' ? (
                    <input type="checkbox" checked={Boolean(value)} onChange={(e) => set(e.target.checked)} data-testid={`plugin-setting-${key}`} />
                  ) : prop.enum ? (
                    <select
                      className="w-full rounded-md border border-border bg-surface px-2 py-1.5"
                      value={String(value ?? '')}
                      onChange={(e) => set(prop.type === 'number' ? Number(e.target.value) : e.target.value)}
                      data-testid={`plugin-setting-${key}`}
                    >
                      {prop.enum.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
                    </select>
                  ) : (
                    <input
                      className="w-full rounded-md border border-border bg-surface px-2 py-1.5"
                      type={prop.type === 'number' ? 'number' : 'text'}
                      min={prop.minimum}
                      max={prop.maximum}
                      value={String(value ?? '')}
                      onChange={(e) => set(prop.type === 'number' ? Number(e.target.value) : e.target.value)}
                      data-testid={`plugin-setting-${key}`}
                    />
                  )}
                  {prop.description && <span className="mt-1 block text-[12px] text-text-3">{prop.description}</span>}
                </label>
              );
            })}
          </div>
          <div className="mt-3 flex gap-2">
            <Button variant="primary" loading={saving} onClick={() => void save(draft)} data-testid="plugin-settings-save">
              Save settings
            </Button>
            <Button variant="outline" disabled={saving} onClick={() => void save(settings.defaults)} data-testid="plugin-settings-reset">
              Reset to defaults
            </Button>
          </div>
        </section>
      )}
      {prompts.length > 0 && (
        <section className="mb-4 rounded-lg border border-border-soft p-4" data-testid="plugin-prompts">
          <h2 className="mb-3 text-[15px] font-semibold text-text">Prompts</h2>
          <ul className="space-y-3">
            {prompts.map((p) => (
              <li key={p.name} data-testid={`plugin-prompt-${p.name}`}>
                <div className="flex items-center gap-2 text-[13px]">
                  <span className="font-medium text-text">{p.name}</span>
                  <StatusLabel tone={p.overridden ? 'primary' : 'neutral'} size="sm">{p.overridden ? 'Edited' : 'Default'}</StatusLabel>
                  {p.defaultChangedSinceEdit && <StatusLabel tone="attention" size="sm">The default changed since your edit</StatusLabel>}
                  {editing !== p.name && (
                    <Button
                      variant="link"
                      onClick={() => { setEditing(p.name); setEditText(p.override ?? p.defaultText ?? ''); }}
                      data-testid={`plugin-prompt-edit-${p.name}`}
                    >
                      Edit
                    </Button>
                  )}
                </div>
                {editing === p.name && (
                  <div className="mt-2">
                    <textarea
                      className="h-40 w-full rounded-md border border-border bg-surface p-2 font-mono text-[12px]"
                      value={editText}
                      onChange={(e) => setEditText(e.target.value)}
                      aria-label={`Edit ${p.name}`}
                      data-testid="plugin-prompt-text"
                    />
                    <div className="mt-2 flex gap-2">
                      <Button variant="primary" onClick={() => void savePrompt(p.name)} data-testid="plugin-prompt-save">Save prompt</Button>
                      <Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
                      {p.overridden && (
                        <Button variant="link" onClick={() => setResetting(p.name)} data-testid="plugin-prompt-reset">Back to default</Button>
                      )}
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      <ConfirmDialog
        isOpen={resetting !== null}
        onCancel={() => setResetting(null)}
        onConfirm={() => resetting && void resetPrompt(resetting)}
        title="Go back to the default prompt?"
        message="Your edited text is replaced by the plugin's default."
        confirmLabel="Back to default"
        confirmVariant="warning"
      />
    </>
  );
};

export default PluginSettingsPanel;
