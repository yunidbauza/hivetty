// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { parseSpawnRequest } from '../../../../electron/shared/guards';
import {
  SESSION_SPLIT_BRIEF_MAX,
  SESSION_SPLIT_TOPIC_MAX,
} from '../../../../electron/shared/session-contract';
import { splitTask } from '../../../../electron/main/sessions/split';

describe('splitTask (#369)', () => {
  it('tells a fork what it owns and that the rest stays with its parent', () => {
    expect(splitTask({ topic: 'open the PR', mode: 'fork' }, 'sess-01')).toBe(
      'You were split off from session sess-01 to work only on this: open the PR. ' +
        'The rest of that conversation stays with sess-01; do not continue it here.',
    );
  });

  it('opens a brief with the handoff, then the task, on one line', () => {
    expect(
      splitTask({ topic: 'file the ticket', mode: 'brief', brief: 'retry drops 429s\n\nin hook.ts\tline 4' }, 'sess-01'),
    ).toBe('Handoff from session sess-01: retry drops 429s in hook.ts line 4. Your task: file the ticket');
  });

  /*
    The child's task goes renderer → `pty:spawn`, whose guard refuses any
    control character (line breaks included) and anything over its text cap.
    A task that guard refuses is a split the tool already reported as done.
  */
  it('always produces a task the spawn guard accepts, at the largest inputs the split guard allows', () => {
    const parent = 'sess-' + 'x'.repeat(58);
    const brief = ('found it\n').repeat(SESSION_SPLIT_BRIEF_MAX).slice(0, SESSION_SPLIT_BRIEF_MAX);
    const topic = 't'.repeat(SESSION_SPLIT_TOPIC_MAX);

    for (const task of [
      splitTask({ topic, mode: 'brief', brief }, parent),
      splitTask({ topic, mode: 'fork' }, parent),
    ]) {
      expect(() => parseSpawnRequest({ sessionId: 'sess-02', projectId: 'p', cols: 80, rows: 24, task })).not.toThrow();
    }
  });
});
