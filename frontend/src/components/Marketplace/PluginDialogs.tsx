/**
 * The three Crewly Plugin dialogs: install (what it can do, who handles
 * changes), update (it asks for your OK again) and uninstall (what stays).
 *
 * @module components/Marketplace/PluginDialogs
 */

import React, { useEffect, useState } from 'react';
import { Button, Modal, ModalBody, ModalFooter } from '@crewly/ui';
import type { PluginDetail, PluginTeamList } from '../../services/crewly-plugin.service';
import { describeAddedPermission, describePermissions, describeRequirements, joinNames, licenseLabel } from './plugin-format';
import { findHandler, HandlerOptions, handlerSentence } from './HandlerPicker';

/** Shared look of the permission list. */
const PermissionList: React.FC<{ detail: PluginDetail; heading: string }> = ({ detail, heading }) => {
  const rows = describePermissions(detail.permissions);
  if (detail.permissionsUnknown) {
    return (
      <p className="mb-3 text-[13px] text-text-2" data-testid="plugin-permissions-unknown">
        Crewly could not read what this plugin can do, so it cannot be allowed right now.
      </p>
    );
  }
  if (rows.length === 0) return null;
  return (
    <div className="mb-3" data-testid="plugin-permissions">
      <p className="mb-1 text-[13px] font-semibold text-text">{heading}</p>
      <ul className="space-y-1.5">
        {rows.map((row) => (
          <li
            key={row.key}
            className={`rounded-md px-2 py-1.5 text-[13px] ${row.spendsMoney ? 'bg-attention-soft text-text' : 'text-text-2'}`}
            data-testid={row.spendsMoney ? 'plugin-permission-money' : 'plugin-permission'}
          >
            <span className={row.spendsMoney ? 'font-semibold' : undefined}>{row.text}</span>
            {row.note && <span className="block text-[12px] text-text-3">{row.note}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
};

/** Props for {@link InstallPluginDialog}. */
export interface InstallPluginDialogProps {
  /** The plugin about to be installed */
  detail: PluginDetail;
  /** Teams the owner of changes can be picked from */
  teams: PluginTeamList;
  /** True while the install request runs */
  busy: boolean;
  /** Close without installing */
  onCancel: () => void;
  /** Install, with the picked team ('' when nobody is picked) */
  onConfirm: (ownerTeam: string) => void;
}

/** Ignore close requests (Esc, backdrop) while an action is running. */
const noop = (): void => undefined;

/**
 * Install dialog: shows everything the plugin can do before it is allowed.
 *
 * @param props - {@link InstallPluginDialogProps}
 * @returns The dialog
 */
export const InstallPluginDialog: React.FC<InstallPluginDialogProps> = ({ detail, teams, busy, onCancel, onConfirm }) => {
  // The team that made the plugin, when it is still there; else the usual default.
  const preselected = findHandler(teams.teams, detail.offeredByTeam)?.id ?? teams.defaultTeam ?? '';
  const [team, setTeam] = useState(preselected);
  useEffect(() => setTeam(preselected), [preselected]);
  const title = detail.manifest?.ui?.title ?? 'a page';
  const needs = describeRequirements(detail);
  const picked = findHandler(teams.teams, team);
  return (
    <Modal isOpen onClose={busy ? noop : onCancel} title={`Install ${detail.name}?`} size="lg" data-testid="plugin-install-dialog">
      <ModalBody>
        <p className="mb-3 text-[13px] text-text-2">
          Crewly Plugin · by {detail.author} · {licenseLabel(detail)}
        </p>
        <PermissionList detail={detail} heading="This plugin will be able to:" />
        {needs.length > 0 && (
          <div className="mb-3" data-testid="plugin-install-needs">
            <p className="mb-1 text-[13px] font-semibold text-text">What it needs</p>
            {needs.map((n) => <p key={n} className="text-[13px] text-text-2">{n}</p>)}
          </div>
        )}
        {detail.permissionsUnknown && (
          <p className="mb-3 text-[13px] font-semibold text-attention" data-testid="plugin-install-blocked-reason">
            Install is turned off until Crewly can read what this plugin can do.
          </p>
        )}
        <div className="mb-3 rounded-md bg-surface-2 px-3 py-2 text-[13px] text-text-2" data-testid="plugin-adds-skills">
          It adds {detail.includesSkills.length} skill{detail.includesSkills.length === 1 ? '' : 's'}:{' '}
          {joinNames(detail.skills.map((s) => s.name))}.
          {detail.adoptableSkills.length > 0 && ` You already have ${joinNames(detail.skills.filter((s) => detail.adoptableSkills.includes(s.id)).map((s) => s.name))}; they are kept.`}
        </div>
        {detail.hasUi && (
          <div className="text-[13px]" data-testid="plugin-owner-choice">
            <p className="mb-1 font-semibold text-text">Who should handle changes made in {title}?</p>
            <HandlerOptions teams={teams.teams} value={team} onChange={setTeam} />
            {picked?.leaderName && <p className="mt-2 font-semibold text-text" data-testid="plugin-owner-sentence">{handlerSentence(picked)}</p>}
            <p className="mt-1 text-[12px] text-text-3">
              When you comment or ask for a redo, this team gets it. You can change this later.
            </p>
          </div>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant="outline" onClick={onCancel} disabled={busy} data-testid="plugin-install-cancel">Cancel</Button>
        <Button variant="primary" onClick={() => onConfirm(team)} loading={busy} disabled={detail.permissionsUnknown} data-testid="plugin-install-confirm">
          Install and allow
        </Button>
      </ModalFooter>
    </Modal>
  );
};

/** Props for {@link UpdatePluginDialog}. */
export interface UpdatePluginDialogProps {
  /** The plugin to update */
  detail: PluginDetail;
  /** True while the request runs */
  busy: boolean;
  /** Close without updating */
  onCancel: () => void;
  /** Update now */
  onConfirm: () => void;
}

/**
 * Update dialog: lists what the new version can do and says what is kept.
 *
 * @param props - {@link UpdatePluginDialogProps}
 * @returns The dialog
 */
export const UpdatePluginDialog: React.FC<UpdatePluginDialogProps> = ({ detail, busy, onCancel, onConfirm }) => (
  <Modal isOpen onClose={busy ? noop : onCancel} title={`Update ${detail.name} to ${detail.version}?`} size="lg" data-testid="plugin-update-dialog">
    <ModalBody>
      {detail.permissionsAdded === null && (
        <p className="mb-3 rounded-md bg-attention-soft px-3 py-2 text-[13px] text-text" data-testid="plugin-update-unchecked">
          Update is turned off: Crewly could not compare this version with the one you have, so it cannot show what is new. Try again in a moment.
        </p>
      )}
      {detail.permissionsAdded !== null && detail.permissionsAdded.length > 0 && (
        <p className="mb-2 text-[13px] font-semibold text-text" data-testid="plugin-update-added">
          New in this version, it can {detail.permissionsAdded.map(describeAddedPermission).join(', ')}
        </p>
      )}
      <PermissionList detail={detail} heading={`Version ${detail.version} will be able to:`} />
      <p className="text-[13px] text-text-2" data-testid="plugin-update-kept">
        Your settings and any prompts you edited are kept. Skills you changed keep your changes.
      </p>
    </ModalBody>
    <ModalFooter>
      <Button variant="outline" onClick={onCancel} disabled={busy} data-testid="plugin-update-cancel">Not now</Button>
      <Button variant="primary" onClick={onConfirm} loading={busy} disabled={detail.permissionsAdded === null} data-testid="plugin-update-confirm">
        Update and allow
      </Button>
    </ModalFooter>
  </Modal>
);

/** Props for {@link UninstallPluginDialog}. */
export interface UninstallPluginDialogProps {
  /** The plugin to remove */
  detail: PluginDetail;
  /** True while the request runs */
  busy: boolean;
  /** Close without removing */
  onCancel: () => void;
  /** Remove; true when the settings and edited prompts should go too */
  onConfirm: (deleteData: boolean) => void;
}

/**
 * Uninstall dialog. The only choice is whether to delete settings and edited
 * prompts, off by default; skills the person already had stay; brought and edited ones are named without a promise.
 *
 * @param props - {@link UninstallPluginDialogProps}
 * @returns The dialog
 */
export const UninstallPluginDialog: React.FC<UninstallPluginDialogProps> = ({ detail, busy, onCancel, onConfirm }) => {
  const [deleteData, setDeleteData] = useState(false);
  const nameOf = (s: PluginDetail['skills'][number]): string => s.name;
  const kept = detail.skills.filter((s) => s.state === 'adoptable').map(nameOf);
  const brought = detail.skills.filter((s) => s.state === 'brought').map(nameOf);
  const edited = detail.skills.filter((s) => s.state === 'edited').map(nameOf);
  return (
    <Modal isOpen onClose={busy ? noop : onCancel} title={`Uninstall ${detail.name}?`} size="md" data-testid="plugin-uninstall-dialog">
      <ModalBody>
        {kept.length > 0 && (
          <div className="mb-3 rounded-md bg-surface-2 px-3 py-2 text-[13px] text-text-2" data-testid="plugin-uninstall-kept">
            <span className="font-semibold text-text">Your {kept.length} skill{kept.length === 1 ? '' : 's'} stay.</span>{' '}
            {joinNames(kept)} {kept.length === 1 ? 'was' : 'were'} yours before the plugin.
          </div>
        )}
        {brought.length > 0 && (
          <div className="mb-3 rounded-md bg-surface-2 px-3 py-2 text-[13px] text-text-2" data-testid="plugin-uninstall-brought">
            <span className="block font-semibold text-text">
              {brought.length === 1 ? 'This skill came' : `These ${brought.length} skills came`} with the plugin and will be removed
            </span>
            {joinNames(brought)}
          </div>
        )}
        {edited.length > 0 && (
          <div className="mb-3 rounded-md bg-attention-soft px-3 py-2 text-[13px] text-text" data-testid="plugin-uninstall-edited">
            You edited {joinNames(edited)}. {edited.length === 1 ? 'That copy is' : 'Those copies are'} kept and {edited.length === 1 ? 'becomes' : 'become'} yours; only the plugin's link to {edited.length === 1 ? 'it' : 'them'} is removed.
          </div>
        )}
        <label className="flex items-start gap-2 text-[13px]">
          <input
            type="checkbox"
            checked={deleteData}
            onChange={(e) => setDeleteData(e.target.checked)}
            className="mt-0.5"
            data-testid="plugin-uninstall-delete-data"
          />
          <span>
            <span className="font-semibold text-text">Also delete my settings and edited prompts</span>
            <span className="block text-[12px] text-text-3">Leave this off to keep them in case you install again.</span>
          </span>
        </label>
        <p className="mt-3 text-[13px] text-text-2">Files the plugin already made stay in your project.</p>
      </ModalBody>
      <ModalFooter>
        <Button variant="outline" onClick={onCancel} disabled={busy} data-testid="plugin-uninstall-cancel">Cancel</Button>
        <Button variant="danger" className="!bg-[#c8423f] !text-white !border-[#c8423f] hover:!bg-[#b53a37]" onClick={() => onConfirm(deleteData)} loading={busy} data-testid="plugin-uninstall-confirm">
          Uninstall
        </Button>
      </ModalFooter>
    </Modal>
  );
};
