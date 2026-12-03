// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { splitTask } from '../../../../electron/main/sessions/split';

describe('splitTask (#369)', () => {
  it('tells a fork what it owns and that the rest stays with its parent', () => {
    expect(splitTask({ topic: 'open the PR', mode: 'fork' }, 'sess-01')).toBe(
      'You were split off from session sess-01 to work only on this: open the PR. ' +
        'The rest of that conversation stays with sess-01; do not continue it here.',
    );
  });

  it('opens a brief with the handoff, then the task', () => {
    expect(splitTask({ topic: 'file the ticket', mode: 'brief', brief: 'retry drops 429s in hook.ts' }, 'sess-01')).toBe(
      'Handoff from session sess-01: retry drops 429s in hook.ts\n\nYour task: file the ticket',
    );
  });
});
