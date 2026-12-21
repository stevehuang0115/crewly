/**
 * Choosing who handles changes made in a plugin's page: a radio list of teams
 * by their leader, and the dialog around it.
 *
 * @module components/Marketplace/HandlerPicker
 */

import React, { useEffect, useState } from 'react';
import { Button, Modal, ModalBody, ModalFooter } from '@crewly/ui';
import type { PluginTeamChoice, PluginTeamList } from '../../services/crewly-plugin.service';

/**
 * A team's name as a label, without saying "team" twice ("Orchestrator Team" stays as is).
 *
 * @param name - Team name
 * @returns The name, with " team" added only when it does not already end in "team"
 */
export function teamLabel(name: string): string {
  return /\bteam$/i.test(name.trim()) ? name.trim() : `${name.trim()} team`;
}

/**
 * One team in words: "Sam, team leader of Product", or the team name when it has no leader.
 *
 * @param team - Team choice
 * @returns The sentence
 */
export function handlerSentence(team: PluginTeamChoice): string {
  return team.leaderName ? `${team.leaderName}, team leader of ${team.name}` : teamLabel(team.name);
}

/**
 * The stored owner, matched by id or by name.
 *
 * @param teams - Teams offered
 * @param stored - Owner team value stored for the plugin
 * @returns The team, or undefined
 */
export function findHandler(teams: PluginTeamChoice[], stored: string | undefined): PluginTeamChoice | undefined {
  if (!stored) return undefined;
  return teams.find((t) => t.id === stored || t.name === stored);
}

/** Props for {@link HandlerOptions}. */
export interface HandlerOptionsProps {
  /** Teams to list */
  teams: PluginTeamChoice[];
  /** Selected team id ('' for nobody) */
  value: string;
  /** Called with the picked team id */
  onChange: (teamId: string) => void;
}

/**
 * Radio list of teams; each shows the leader's name with the team under it.
 *
 * @param props - {@link HandlerOptionsProps}
 * @returns The list
 */
export const HandlerOptions: React.FC<HandlerOptionsProps> = ({ teams, value, onChange }) => (
  <div role="radiogroup" aria-label="Who handles changes" className="space-y-1.5" data-testid="plugin-handler-options">
    {teams.map((t) => (
      <label key={t.id} className="flex cursor-pointer items-start gap-2 rounded-md border border-border px-3 py-2 text-[13px]">
        <input type="radio" name="plugin-handler" className="mt-1" checked={value === t.id} onChange={() => onChange(t.id)} data-testid="plugin-handler-option" />
        <span>
          <span className="block font-semibold text-text">{t.leaderName ?? teamLabel(t.name)}</span>
          {t.leaderName && <span className="block text-[12px] text-text-3">Team leader, {teamLabel(t.name)}</span>}
        </span>
      </label>
    ))}
    <label className="flex cursor-pointer items-start gap-2 rounded-md border border-border px-3 py-2 text-[13px]">
      <input type="radio" name="plugin-handler" className="mt-1" checked={value === ''} onChange={() => onChange('')} data-testid="plugin-handler-nobody" />
      <span className="block font-semibold text-text">Nobody for now</span>
    </label>
  </div>
);

/** Props for {@link HandlerPicker}. */
export interface HandlerPickerProps {
  /** Teams to pick from */
  teams: PluginTeamList;
  /** Team that handles changes now ('' for nobody) */
  current: string;
  /** True while saving */
  busy: boolean;
  /** Close without saving */
  onCancel: () => void;
  /** Save the picked team id */
  onSave: (teamId: string) => void;
}

/**
 * Dialog to change who handles changes: radio list, Cancel and Save.
 *
 * @param props - {@link HandlerPickerProps}
 * @returns The dialog
 */
export const HandlerPicker: React.FC<HandlerPickerProps> = ({ teams, current, busy, onCancel, onSave }) => {
  const [value, setValue] = useState(current);
  useEffect(() => setValue(current), [current]);
  return (
    <Modal isOpen onClose={busy ? () => undefined : onCancel} title="Who handles changes?" size="md" data-testid="plugin-handler-dialog">
      <ModalBody>
        <p className="mb-3 text-[13px] text-text-2">When you comment on the plugin's page or ask for a redo, this person's team gets it.</p>
        <HandlerOptions teams={teams.teams} value={value} onChange={setValue} />
      </ModalBody>
      <ModalFooter>
        <Button variant="outline" onClick={onCancel} disabled={busy} data-testid="plugin-handler-cancel">Cancel</Button>
        <Button variant="primary" onClick={() => onSave(value)} loading={busy} data-testid="plugin-handler-save">Save</Button>
      </ModalFooter>
    </Modal>
  );
};
