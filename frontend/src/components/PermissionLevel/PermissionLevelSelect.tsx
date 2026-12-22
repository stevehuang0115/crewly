/**
 * Picks how much an agent may do without asking its owner.
 */

import React from 'react';
import { FormSelect } from '@crewly/ui/Form';
import { PERMISSION_LEVEL_OPTIONS } from './permission-level';

interface PermissionLevelSelectProps {
  /** The chosen level; an empty string means "inherit". */
  value: string;
  /** Called with the new level, or an empty string for "inherit". */
  onChange: (value: string) => void;
  /** Label of the inherit option (for example "Follow the team"). Omit to offer no inherit option. */
  inheritLabel?: string;
  /** Accessible name of the select. */
  ariaLabel?: string;
  /** Show the select greyed out. */
  disabled?: boolean;
}

/**
 * A select of the three permission levels, with one line saying what the
 * chosen level means.
 *
 * @param props - See {@link PermissionLevelSelectProps}
 * @returns The select and its hint
 */
export const PermissionLevelSelect: React.FC<PermissionLevelSelectProps> = ({ value, onChange, inheritLabel, ariaLabel = 'Permission level', disabled }) => {
  const hint = PERMISSION_LEVEL_OPTIONS.find((o) => o.value === value)?.hint;
  return (
    <div data-testid="permission-level">
      <FormSelect aria-label={ariaLabel} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {inheritLabel !== undefined && <option value="">{inheritLabel}</option>}
        {PERMISSION_LEVEL_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </FormSelect>
      {hint && <p className="mt-1 text-xs text-text-secondary-dark" data-testid="permission-level-hint">{hint}</p>}
    </div>
  );
};
