// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { SPLIT_SKILL } from '../../../../../electron/main/harness/claude-code/split-skill';
import { SESSION_SPLIT_TOOL } from '../../../../../electron/shared/ledger-tools';

describe('the /split skill (#369)', () => {
  it('is a skill Claude Code can load, named split', () => {
    expect(SPLIT_SKILL).toMatch(/^---\nname: split\ndescription: >-\n/);
  });

  it('calls the tool by its real name, and takes the topic from the arguments', () => {
    expect(SPLIT_SKILL).toContain(`\`${SESSION_SPLIT_TOOL.name}\``);
    expect(SPLIT_SKILL).toContain('$ARGUMENTS');
  });

  it('asks for a topic it was not given, and stops working on it after', () => {
    expect(SPLIT_SKILL).toMatch(/no topic was given, ask for one/i);
    expect(SPLIT_SKILL).toMatch(/stop working on that topic here/i);
  });
});
