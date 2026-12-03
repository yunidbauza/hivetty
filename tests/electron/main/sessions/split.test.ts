// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { parseSpawnRequest } from '../../../../electron/shared/guards';
import {
  SESSION_SPLIT_BRIEF_MAX,
  SESSION_SPLIT_TOPIC_MAX,
  sessionNameFromPrompt,
} from '../../../../electron/shared/session-contract';
import { splitTask } from '../../../../electron/main/sessions/split';

describe('splitTask (#369)', () => {
  it('tells a fork its topic first, and that the rest of the conversation is not its to continue', () => {
    expect(splitTask({ topic: 'open the PR', mode: 'fork' })).toBe(
      'open the PR. You were split off from the conversation above to work only on this; ' +
        'the rest of it stays in the session it came from, so do not continue it here.',
    );
  });

  it('opens a brief with its topic, then the handoff, on one line', () => {
    expect(
      splitTask({ topic: 'file the ticket', mode: 'brief', brief: 'retry drops 429s\n\nin hook.ts\tline 4' }),
    ).toBe('file the ticket. Handoff from the session this was split from: retry drops 429s in hook.ts line 4');
  });

  /*
    The first prompt names the row until Claude's title arrives, and a parent
    id such as `sess-01` reads as a ticket key there, which wins over any word.
    So the prompt carries no id at all, and the topic leads.
  */
  /*
    The topic leads the child's first prompt, and Claude Code reads a prompt
    that starts with `/` as a slash command, so a topic of `/done` would close
    the child. The leading command characters are dropped, never run.
  */
  it('never lets a topic open the prompt as a command', () => {
    for (const topic of ['/done now', '!rm -rf x', '#remember this', ' / /exit', '/']) {
      for (const mode of ['fork', 'brief'] as const) {
        const task = splitTask({ topic, mode, ...(mode === 'brief' ? { brief: 'b' } : {}) });

        expect(task).not.toMatch(/^[\s/!#]/);
      }
    }
    expect(splitTask({ topic: '/done now', mode: 'fork' })).toMatch(/^done now\. /);
  });

  it('names the child after its topic, whatever the parent is called', () => {
    for (const mode of ['fork', 'brief'] as const) {
      const task = splitTask({ topic: 'retry budget', mode, ...(mode === 'brief' ? { brief: 'see hook.ts' } : {}) });

      expect(task).not.toMatch(/sess-/);
      expect(sessionNameFromPrompt(task)).toMatch(/^retry-budget/);
    }
  });

  /*
    The child's task goes renderer → `pty:spawn`, whose guard refuses any
    control character (line breaks included) and anything over its text cap.
    A task that guard refuses is a split the tool already reported as done.
  */
  it('always produces a task the spawn guard accepts, at the largest inputs the split guard allows', () => {
    const brief = ('found it\n').repeat(SESSION_SPLIT_BRIEF_MAX).slice(0, SESSION_SPLIT_BRIEF_MAX);
    const topic = 't'.repeat(SESSION_SPLIT_TOPIC_MAX);

    for (const task of [
      splitTask({ topic, mode: 'brief', brief }),
      splitTask({ topic, mode: 'fork' }),
    ]) {
      expect(() => parseSpawnRequest({ sessionId: 'sess-02', projectId: 'p', cols: 80, rows: 24, task })).not.toThrow();
    }
  });
});
