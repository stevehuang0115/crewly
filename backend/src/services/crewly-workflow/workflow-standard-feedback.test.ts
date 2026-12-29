import { FEEDBACK_DRIFT_AT, FEEDBACK_SHOWN, feedbackDisagrees, readOwnerVerdict, renderFeedbackForBrief, summarizeFeedback } from './workflow-standard-feedback.js';
import { contentWorkflowV2 } from './workflow-test-fixtures.js';
import type { StandardFeedback } from './workflow.types.js';

const def = contentWorkflowV2();

function fb(over: Partial<StandardFeedback> = {}): StandardFeedback {
  return { id: 'fb-1', at: '2026-12-29T10:00:00.000Z', runId: 'run-0001-aaaa', verdict: 'accepted', by: 'owner', packVersion: 1, ...over };
}

describe('the owner\'s decisions on finished work', () => {
  it('reads a decision and names what is wrong with one', () => {
    expect(readOwnerVerdict({ verdict: 'Accepted', note: '  good  ' })).toEqual({ value: { verdict: 'accepted', note: 'good', keep: false } });
    expect(readOwnerVerdict({ verdict: 'rejected', item: 'video  1', title: 'Glasses', ref: 'https://example.com/v', note: 'Too slow' })).toEqual({
      value: { verdict: 'rejected', item: 'video 1', title: 'Glasses', ref: 'https://example.com/v', note: 'Too slow', keep: false },
    });
    expect(readOwnerVerdict({ verdict: 'fine' })).toEqual({ error: 'verdict must be "accepted" or "rejected"' });
    expect(readOwnerVerdict(null)).toHaveProperty('error');
    expect(readOwnerVerdict({ verdict: 'rejected', keep: true })).toHaveProperty('error');
    expect(readOwnerVerdict({ verdict: 'accepted', keep: true, title: 'Glasses' })).toHaveProperty('error');
    expect(readOwnerVerdict({ verdict: 'accepted', keep: true, title: 'Glasses', ref: 'out/glasses.mp4' })).toMatchObject({ value: { keep: true } });
  });

  it('calls it a disagreement when the verifier passed what the owner sent back, or failed what the owner accepted', () => {
    expect(feedbackDisagrees({ verdict: 'rejected', score: 84 }, 80)).toBe(true);
    expect(feedbackDisagrees({ verdict: 'rejected', score: 70 }, 80)).toBe(false);
    expect(feedbackDisagrees({ verdict: 'accepted', score: 70 }, 80)).toBe(true);
    expect(feedbackDisagrees({ verdict: 'accepted', score: 80 }, 80)).toBe(false);
    // Nothing to compare.
    expect(feedbackDisagrees({ verdict: 'rejected' }, 80)).toBe(false);
    expect(feedbackDisagrees({ verdict: 'rejected', score: 84 }, undefined)).toBe(false);
  });

  it('counts drift only from the owner\'s own decisions on the pack version in use', () => {
    const entries = [
      fb({ id: 'a', verdict: 'rejected', score: 85, packVersion: 1 }),
      fb({ id: 'b', verdict: 'rejected', score: 86, packVersion: 2 }),
      fb({ id: 'c', verdict: 'rejected', score: 90, packVersion: 2, relayed: true, by: 'team-ella' }),
      fb({ id: 'd', verdict: 'accepted', score: 88, packVersion: 2 }),
    ];
    const one = summarizeFeedback(def, entries, 2);
    expect(one).toMatchObject({ accepted: 1, rejected: 3, disagreements: 1, drift: false });
    expect(one.latest.map((f) => f.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(FEEDBACK_DRIFT_AT).toBe(2);
    const two = summarizeFeedback(def, [...entries, fb({ id: 'e', verdict: 'accepted', score: 60, packVersion: 2 })], 2);
    expect(two).toMatchObject({ disagreements: 2, drift: true });
    const many = Array.from({ length: 12 }, (_, i) => fb({ id: `x${i}` }));
    expect(summarizeFeedback(def, many, 1).latest).toHaveLength(FEEDBACK_SHOWN);
  });

  it('briefs the next run with the decisions, marks what an agent passed on, and says when the pack has drifted', () => {
    expect(renderFeedbackForBrief(def, undefined)).toEqual([]);
    expect(renderFeedbackForBrief(def, summarizeFeedback(def, [], 1))).toEqual([]);
    const text = renderFeedbackForBrief(
      def,
      summarizeFeedback(def, [
        fb({ id: 'a', verdict: 'rejected', score: 85, title: 'Glasses video', ref: 'out/glasses.mp4', note: 'The first three seconds say nothing' }),
        fb({ id: 'b', verdict: 'accepted', by: 'team-ella', relayed: true, note: 'ok ship it' }),
      ], 1),
    ).join('\n');
    expect(text).toContain('## What the owner decided on earlier work');
    expect(text).toContain('Sent back: Glasses video out/glasses.mp4 (the verifier gave it 85): "The first three seconds say nothing"');
    expect(text).toContain('Accepted: run run-0001: "ok ship it" [passed on by team-ella, not recorded by the owner]');
    expect(text).toContain('does not pass, whatever its total');
    expect(text).not.toContain('no longer measures');
    const drifted = renderFeedbackForBrief(def, summarizeFeedback(def, [fb({ id: 'a', verdict: 'rejected', score: 85 }), fb({ id: 'b', verdict: 'rejected', score: 91 })], 1)).join('\n');
    expect(drifted).toContain('The owner disagreed with the verifier 2 times on this version of the pack.');
    expect(drifted).toContain(`crewly workflow standard ${def.id} --team <team id> --research`);
  });
});
