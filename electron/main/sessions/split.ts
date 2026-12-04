import type { SessionSplitRequest } from '@shared/session-contract';

/** Runs of whitespace, line breaks and tabs included, as one space. */
const oneLine = (text: string): string => text.replaceAll(/\s+/g, ' ').trim();

/**
 * The topic, safe to open a prompt with. Claude Code reads a first prompt
 * that starts with `/` as a slash command (`!` and `#` are input modes too),
 * so a topic of `/done` would close the child it was meant to start. The
 * model writes the topic, so the characters are dropped here, where the
 * prompt is built, rather than trusted.
 */
const leading = (topic: string): string => oneLine(topic).replace(/^[\s/!#]+/, '');

/**
 * The first prompt a split's child opens with (#369).
 *
 * Composed here, in main, rather than by the model or the renderer: the child
 * must hear the same two facts whichever way the split was asked for. One is
 * what it owns. The other, for a fork, is that the rest of the conversation it
 * inherited is not its to carry on, or a forked child picks up the parent's
 * thread as readily as its own.
 *
 * **One line, always.** The task travels renderer → `pty:spawn`, whose guard
 * refuses every control character, line breaks included, and a refusal there
 * would come after the tool had already told the model the split worked. The
 * topic and brief caps in `session-contract.ts` are sized so the longest task
 * this can build stays under that guard's text cap; `split.test.ts` proves it.
 *
 * **The topic leads, and no session id appears.** This prompt names the row
 * until Claude's own title arrives (`sessionNameFromPrompt`), which reads the
 * first words and lets a ticket-shaped token win outright. A parent id such as
 * `sess-01` is ticket-shaped, so naming the parent here named the child
 * `SESS-01`. A fork already holds the parent's whole conversation, and a brief
 * says what it needs in its own words.
 */
export const splitTask = (request: SessionSplitRequest): string =>
  request.mode === 'fork'
    ? `${leading(request.topic)}. You were split off from the conversation above to work only on this; ` +
      'the rest of it stays in the session it came from, so do not continue it here.'
    : `${leading(request.topic)}. Handoff from the session this was split from: ${oneLine(request.brief ?? '')}`;
