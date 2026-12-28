/**
 * Tests for Key Result types — validators, factory, and computation functions.
 *
 * @module types/v2/key-result.types.test
 */

import {
  isValidKRMetricType,
  isValidKRStatus,
  isValidKRMeasurementSource,
  validateCreateKeyResultInput,
  isKeyResult,
  createKeyResult,
  computeKRProgress,
  deriveKRStatus,
  deriveCascadeChildStatus,
  deriveOKRRecommendation,
  computeRolledUpProgress,
  readKRVerification,
  isKRConfirmed,
} from './key-result.types.js';
import type { CascadeOKRSummary, MissionOKRSummary } from './key-result.types.js';

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

describe('isValidKRMetricType', () => {
  it('should accept valid types', () => {
    expect(isValidKRMetricType('number')).toBe(true);
    expect(isValidKRMetricType('percentage')).toBe(true);
    expect(isValidKRMetricType('boolean')).toBe(true);
    expect(isValidKRMetricType('currency')).toBe(true);
  });

  it('should reject invalid types', () => {
    expect(isValidKRMetricType('string')).toBe(false);
    expect(isValidKRMetricType(42)).toBe(false);
    expect(isValidKRMetricType(null)).toBe(false);
  });
});

describe('isValidKRStatus', () => {
  it('should accept valid statuses', () => {
    expect(isValidKRStatus('not_started')).toBe(true);
    expect(isValidKRStatus('on_track')).toBe(true);
    expect(isValidKRStatus('achieved')).toBe(true);
  });

  it('should reject invalid statuses', () => {
    expect(isValidKRStatus('done')).toBe(false);
    expect(isValidKRStatus('')).toBe(false);
  });
});

describe('isValidKRMeasurementSource', () => {
  it('should accept valid sources', () => {
    expect(isValidKRMeasurementSource('manual')).toBe(true);
    expect(isValidKRMeasurementSource('task_completion')).toBe(true);
    expect(isValidKRMeasurementSource('skill_output')).toBe(true);
  });

  it('should reject invalid sources', () => {
    expect(isValidKRMeasurementSource('api')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// validateCreateKeyResultInput
// ---------------------------------------------------------------------------

describe('validateCreateKeyResultInput', () => {
  const validInput = {
    missionId: 'mission-1',
    title: 'Reduce latency to 200ms',
    metricType: 'number',
    baseline: 500,
    target: 200,
    unit: 'ms',
  };

  it('should return empty array for valid input', () => {
    expect(validateCreateKeyResultInput(validInput)).toEqual([]);
  });

  it('should require missionId', () => {
    const errors = validateCreateKeyResultInput({ ...validInput, missionId: undefined });
    expect(errors).toContain('missionId is required');
  });

  it('should require title', () => {
    const errors = validateCreateKeyResultInput({ ...validInput, title: '' });
    expect(errors).toContain('title is required');
  });

  it('should require valid metricType', () => {
    const errors = validateCreateKeyResultInput({ ...validInput, metricType: 'invalid' });
    expect(errors.some(e => e.includes('metricType'))).toBe(true);
  });

  it('should require numeric baseline and target', () => {
    const errors = validateCreateKeyResultInput({ ...validInput, baseline: 'a', target: 'b' });
    expect(errors).toContain('baseline must be a number');
    expect(errors).toContain('target must be a number');
  });

  it('should reject equal baseline and target', () => {
    const errors = validateCreateKeyResultInput({ ...validInput, baseline: 100, target: 100 });
    expect(errors).toContain('baseline and target must be different');
  });

  it('should reject non-object input', () => {
    expect(validateCreateKeyResultInput(null)).toEqual(['Input must be an object']);
    expect(validateCreateKeyResultInput('string')).toEqual(['Input must be an object']);
  });
});

// ---------------------------------------------------------------------------
// isKeyResult
// ---------------------------------------------------------------------------

describe('isKeyResult', () => {
  it('should accept valid KeyResult', () => {
    const kr = createKeyResult({
      missionId: 'mission-1',
      title: 'Test KR',
      metricType: 'number',
      baseline: 0,
      target: 100,
      unit: 'count',
    });
    expect(isKeyResult(kr)).toBe(true);
  });

  it('should reject incomplete objects', () => {
    expect(isKeyResult({})).toBe(false);
    expect(isKeyResult(null)).toBe(false);
    expect(isKeyResult({ id: '1', missionId: '2' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// createKeyResult
// ---------------------------------------------------------------------------

describe('createKeyResult', () => {
  it('should create with correct defaults', () => {
    const kr = createKeyResult({
      missionId: 'mission-1',
      title: 'Latency target',
      metricType: 'number',
      baseline: 500,
      target: 200,
      unit: 'ms',
    });

    expect(kr.id).toBeDefined();
    expect(kr.missionId).toBe('mission-1');
    expect(kr.current).toBe(500); // starts at baseline
    expect(kr.status).toBe('not_started');
    expect(kr.measurementSource).toBe('manual');
    expect(kr.linkedWorkItemIds).toEqual([]);
    expect(kr.measurements).toEqual([]);
  });

  it('should accept optional measurementSource', () => {
    const kr = createKeyResult({
      missionId: 'm1',
      title: 'KR',
      metricType: 'percentage',
      baseline: 0,
      target: 80,
      unit: '%',
      measurementSource: 'task_completion',
    });
    expect(kr.measurementSource).toBe('task_completion');
  });
});

// ---------------------------------------------------------------------------
// computeKRProgress
// ---------------------------------------------------------------------------

describe('computeKRProgress', () => {
  it('should compute 0% at baseline', () => {
    expect(computeKRProgress({ baseline: 0, target: 100, current: 0 })).toBe(0);
  });

  it('should compute 100% at target', () => {
    expect(computeKRProgress({ baseline: 0, target: 100, current: 100 })).toBe(100);
  });

  it('should compute 50% at midpoint', () => {
    expect(computeKRProgress({ baseline: 0, target: 100, current: 50 })).toBe(50);
  });

  it('should handle "lower is better" (target < baseline)', () => {
    // Latency: baseline=500ms, target=200ms, current=350ms
    // Progress = (350-500)/(200-500) = -150/-300 = 50%
    expect(computeKRProgress({ baseline: 500, target: 200, current: 350 })).toBe(50);
  });

  it('should clamp to 0-100', () => {
    expect(computeKRProgress({ baseline: 0, target: 100, current: -20 })).toBe(0);
    expect(computeKRProgress({ baseline: 0, target: 100, current: 150 })).toBe(100);
  });

  it('should return 100% if baseline equals target', () => {
    expect(computeKRProgress({ baseline: 50, target: 50, current: 50 })).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// deriveKRStatus
// ---------------------------------------------------------------------------

describe('deriveKRStatus', () => {
  it('should return achieved at 100%+', () => {
    expect(deriveKRStatus(100, 100, 0)).toBe('achieved');
    expect(deriveKRStatus(110, 110, 0)).toBe('achieved');
  });

  it('should return not_started when current equals baseline', () => {
    expect(deriveKRStatus(0, 0, 0)).toBe('not_started');
  });

  it('should return on_track at 50%+', () => {
    expect(deriveKRStatus(60, 60, 0)).toBe('on_track');
  });

  it('should return at_risk at 25-49%', () => {
    expect(deriveKRStatus(30, 30, 0)).toBe('at_risk');
  });

  it('should return off_track below 25%', () => {
    expect(deriveKRStatus(10, 10, 0)).toBe('off_track');
  });
});

// ---------------------------------------------------------------------------
// deriveCascadeChildStatus (finding 1: no baseline-equality short-circuit)
// ---------------------------------------------------------------------------

describe('deriveCascadeChildStatus', () => {
  it('maps a stalled 0% child to off_track (NOT not_started)', () => {
    // The crux of finding 1: deriveKRStatus(0, 0, 0) is not_started, but a
    // cascade child stalled at 0% is a genuine off_track signal.
    expect(deriveCascadeChildStatus(0)).toBe('off_track');
    expect(deriveKRStatus(0, 0, 0)).toBe('not_started');
  });

  it('mirrors the deriveKRStatus banding for non-zero progress', () => {
    expect(deriveCascadeChildStatus(100)).toBe('achieved');
    expect(deriveCascadeChildStatus(50)).toBe('on_track');
    expect(deriveCascadeChildStatus(25)).toBe('at_risk');
    expect(deriveCascadeChildStatus(24)).toBe('off_track');
  });
});

// ---------------------------------------------------------------------------
// deriveOKRRecommendation
// ---------------------------------------------------------------------------

describe('deriveOKRRecommendation', () => {
  it('should return continue when most KRs are healthy', () => {
    expect(deriveOKRRecommendation(['achieved', 'on_track', 'on_track'])).toBe('continue');
  });

  it('should return adjust_strategy with mixed results', () => {
    expect(deriveOKRRecommendation(['on_track', 'at_risk', 'at_risk'])).toBe('adjust_strategy');
  });

  it('should return replan when many KRs are off track', () => {
    expect(deriveOKRRecommendation(['off_track', 'off_track', 'on_track'])).toBe('replan');
  });

  it('should return escalate after 2+ stale cycles', () => {
    expect(deriveOKRRecommendation(['at_risk', 'at_risk'], 2)).toBe('escalate');
    expect(deriveOKRRecommendation(['on_track', 'on_track'], 3)).toBe('escalate');
  });

  it('should return continue for empty KR list', () => {
    expect(deriveOKRRecommendation([])).toBe('continue');
  });
});

// ---------------------------------------------------------------------------
// computeRolledUpProgress (cascade roll-up math)
// ---------------------------------------------------------------------------

describe('computeRolledUpProgress', () => {
  it('returns own progress (rounded) for a leaf with no children', () => {
    expect(computeRolledUpProgress(40, [])).toBe(40);
    expect(computeRolledUpProgress(40.4, [])).toBe(40);
    expect(computeRolledUpProgress(0, [])).toBe(0);
  });

  it('equal-weights own progress with each child progress', () => {
    // (40 + 80 + 60) / 3 = 60
    expect(computeRolledUpProgress(40, [80, 60])).toBe(60);
  });

  it('rounds the average to an integer', () => {
    // (50 + 51) / 2 = 50.5 -> 51
    expect(computeRolledUpProgress(50, [51])).toBe(51);
  });

  it('treats a single child as equal weight with the parent', () => {
    // (100 + 0) / 2 = 50
    expect(computeRolledUpProgress(100, [0])).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// CascadeOKRSummary type shape
// ---------------------------------------------------------------------------

describe('CascadeOKRSummary', () => {
  it('extends MissionOKRSummary with cascade fields', () => {
    const leaf: CascadeOKRSummary = {
      missionId: 'proj-1',
      totalKRs: 1,
      achieved: 0,
      onTrack: 1,
      atRisk: 0,
      offTrack: 0,
      notStarted: 0,
      overallProgress: 70,
      recommendation: 'continue',
      level: 'project',
      childMissionCount: 0,
      rolledUpProgress: 70,
      children: [],
    };
    const parent: CascadeOKRSummary = {
      missionId: 'team-1',
      totalKRs: 0,
      achieved: 0,
      onTrack: 0,
      atRisk: 0,
      offTrack: 0,
      notStarted: 0,
      overallProgress: 0,
      recommendation: 'continue',
      level: 'team',
      childMissionCount: 1,
      rolledUpProgress: 35,
      children: [leaf],
    };
    // A CascadeOKRSummary is assignable to a MissionOKRSummary (it extends it).
    const base: MissionOKRSummary = parent;
    expect(base.missionId).toBe('team-1');
    expect(parent.children).toHaveLength(1);
    expect(parent.children[0].level).toBe('project');
    expect(parent.childMissionCount).toBe(1);
  });
});

describe('how a key result is accepted', () => {
  it('reads a verification and tidies its text', () => {
    expect(readKRVerification({ kind: 'check', how: '  npm test   passes on main ' })).toEqual({ value: { kind: 'check', how: 'npm test passes on main' }, errors: [] });
    expect(readKRVerification({ kind: 'workflow', how: 'The judge scores it', workflowId: 'content-production', minScore: 80 }).value).toEqual({
      kind: 'workflow',
      how: 'The judge scores it',
      workflowId: 'content-production',
      minScore: 80,
    });
    // workflowId and minScore mean nothing outside a workflow acceptance.
    expect(readKRVerification({ kind: 'metric', how: 'Plausible', workflowId: 'x', minScore: 5 }).value).toEqual({ kind: 'metric', how: 'Plausible' });
  });

  it('says what is wrong', () => {
    expect(readKRVerification(null).errors).toEqual(['verification must be an object with kind and how']);
    expect(readKRVerification({ kind: 'vibes', how: '' }).errors).toEqual([
      'verification.kind must be one of: metric, check, workflow',
      'verification.how is required: where the number is read, what is run, or what the verifier looks at',
    ]);
    expect(readKRVerification({ kind: 'workflow', how: 'x' }).errors).toEqual(['verification.workflowId is required for kind workflow']);
    expect(readKRVerification({ kind: 'metric', how: 'x'.repeat(501) }).errors).toEqual(['verification.how must be 500 characters or fewer']);
  });

  it('create keeps a valid verification and refuses a bad one', () => {
    const input = { missionId: 'm', title: 'T', metricType: 'number' as const, baseline: 0, target: 10, unit: 'u' };
    expect(createKeyResult({ ...input, verification: { kind: 'metric', how: 'Plausible' } }).verification).toEqual({ kind: 'metric', how: 'Plausible' });
    expect(createKeyResult(input).verification).toBeUndefined();
    expect(validateCreateKeyResultInput({ ...input, verification: { kind: 'vibes', how: 'x' } })).toEqual(['verification.kind must be one of: metric, check, workflow']);
  });

  it('a confirmation holds only while the target and the acceptance are what the owner saw', () => {
    const verification = { kind: 'metric' as const, how: 'Plausible' };
    const confirmed = { by: 'owner', at: '2026-12-28T00:00:00.000Z', target: 10, how: 'Plausible' };
    expect(isKRConfirmed({ target: 10, verification, confirmed })).toBe(true);
    expect(isKRConfirmed({ target: 5, verification, confirmed })).toBe(false);
    expect(isKRConfirmed({ target: 10, verification: { kind: 'metric', how: 'I looked' }, confirmed })).toBe(false);
    expect(isKRConfirmed({ target: 10, verification })).toBe(false);
    expect(isKRConfirmed({ target: 10, confirmed })).toBe(false);
  });
});
