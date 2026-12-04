import { SESSION_SPLIT_TOOL } from '@shared/ledger-tools';
import { SPLIT_SKILL_NAME } from '@shared/skills-contract';

/**
 * The built-in `/split` (#369), owned by the app and rewritten on every launch.
 *
 * A thin front end for the `session_split` tool. The tool does the work; this
 * file only gives the person a slash command for it, and gives the model the
 * judgement the tool's schema cannot carry: which mode fits, and what a brief
 * must say for a session that starts with none of this conversation.
 *
 * The tool name is interpolated rather than spelled, so a rename of the tool
 * cannot leave the skill calling something that no longer exists.
 */
export const SPLIT_SKILL = `---
name: ${SPLIT_SKILL_NAME}
description: >-
  Split a side topic off into a new HiveTTY session. Use when the person types
  /hive:split, or agrees to split a side topic you offered.
---
The person wants this topic in its own session: $ARGUMENTS

1. If no topic was given, ask for one in one line and stop.
2. Pick the mode. Use "fork" when the topic depends on what this conversation
   found: the new session starts with the whole conversation so far. Use
   "brief" when the topic is small and stands alone: the new session starts
   fresh, so write the brief it needs. Say what was found, where it lives, and
   what is left to do.
3. Call the hive MCP tool \`${SESSION_SPLIT_TOOL.name}\` with the topic, the mode,
   and the brief in brief mode.
4. Say in one line that the new session is opening in the background. Then
   stop working on that topic here.
`;
