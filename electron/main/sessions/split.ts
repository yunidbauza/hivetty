import type { SessionSplitRequest } from '@shared/session-contract';

/** Runs of whitespace, line breaks and tabs included, as one space. */
const oneLine = (text: string): string => text.replaceAll(/\s+/g, ' ').trim();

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
 */
export const splitTask = (request: SessionSplitRequest, parentId: string): string =>
  request.mode === 'fork'
    ? `You were split off from session ${parentId} to work only on this: ${oneLine(request.topic)}. ` +
      `The rest of that conversation stays with ${parentId}; do not continue it here.`
    : `Handoff from session ${parentId}: ${oneLine(request.brief ?? '')}. Your task: ${oneLine(request.topic)}`;
