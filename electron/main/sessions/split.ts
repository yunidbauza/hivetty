import type { SessionSplitRequest } from '@shared/session-contract';

/**
 * The first prompt a split's child opens with (#369).
 *
 * Composed here, in main, rather than by the model or the renderer: the child
 * must hear the same two facts whichever way the split was asked for. One is
 * what it owns. The other, for a fork, is that the rest of the conversation it
 * inherited is not its to carry on, or a forked child picks up the parent's
 * thread as readily as its own.
 *
 * Line breaks are left alone. The launcher flattens them before the prompt
 * reaches a command line (see `sessionCommand`).
 */
export const splitTask = (request: SessionSplitRequest, parentId: string): string =>
  request.mode === 'fork'
    ? `You were split off from session ${parentId} to work only on this: ${request.topic}. ` +
      `The rest of that conversation stays with ${parentId}; do not continue it here.`
    : `Handoff from session ${parentId}: ${request.brief ?? ''}\n\nYour task: ${request.topic}`;
