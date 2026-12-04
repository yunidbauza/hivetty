import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { StringDecoder } from 'node:string_decoder';

import { AGENTS_PATH, type AgentsDirectory } from '@shared/agent-contract';
import {
  DEFAULT_RECEIVER,
  PROJECT_AUTO_MERGE_MAX_BYTES,
  PROJECT_AUTO_MERGE_PATH,
  PROJECTS_PATH,
  ProjectAutoMergeRefused,
  type ProjectAutoMergeRequest,
  type ProjectsDirectory,
} from '@shared/config-contract';
import {
  PR_LOOKUP_MAX_BYTES,
  PR_MERGE_MAX_BYTES,
  PR_MERGE_PATH,
  PR_PATH,
  type PrLookup,
  type PrLookupReply,
  type PrMergeReply,
  type PrMergeRequest,
} from '@shared/github-contract';
import {
  parseAddJiraCommentRequest,
  parseJiraIssueRequest,
  parseJiraTransitionByName,
  parseJiraUsersRequest,
  parseLedgerPostBody,
  parseLedgerReadQuery,
  parsePrLookup,
  parsePrMerge,
  parseProjectAutoMergeRequest,
  parseSessionSplitRequest,
} from '@shared/guards';
import {
  HOOK_HEADER_RUN,
  HOOK_HEADER_RUN_TOKEN,
  HOOK_HEADER_SESSION,
  HOOK_HEADER_TOKEN,
  HOOK_MAX_BODY_BYTES,
  DONE_PATH,
  HOOK_PATH,
  READY_PATH,
  type HookAgentEvent,
  type HookStatusEvent,
  type HookTicketIntentEvent,
} from '@shared/hook-contract';
import {
  JIRA_COMMENT_PATH,
  JIRA_GET_PATH,
  JIRA_TOOL_MAX_BYTES,
  JIRA_TRANSITION_PATH,
  JIRA_USERS_PATH,
  type JiraComment,
  type JiraResult,
  type JiraToolHandlers,
  type JiraToolIssue,
  type JiraToolTransitionReply,
  type JiraUser,
} from '@shared/jira-contract';
import {
  LEDGER_POST_PATH,
  LEDGER_READ_PATH,
  parseLedgerMarker,
  type LedgerPostRequest,
  type LedgerReadQuery,
  type LedgerResult,
  type LedgerSnapshot,
} from '@shared/ledger-contract';
import { keepNewest, resolveRef } from '@shared/ledger-derive';
import {
  MCP_MAX_BODY_BYTES,
  MCP_PATH,
  ReceiverError,
  type JsonRpcRequest,
  type ReceiverClient,
} from '@shared/mcp-contract';
import { handleMessage, type RpcHandlers } from '@shared/mcp-protocol';
import { createCursorStore, createToolHandlers, type CursorStore } from '@shared/mcp-tools';
import {
  METRICS_MAX_BODY_BYTES,
  METRICS_PATH,
  type SessionMetrics,
} from '@shared/metrics-contract';
import type { PlanUpdate } from '@shared/plan-contract';
import {
  SESSION_SPLIT_MAX_BYTES,
  SESSION_SPLIT_PATH,
  SessionSplitRefused,
  sessionNameFromPrompt,
  type SessionSplitReply,
  type SessionSplitRequest,
} from '@shared/session-contract';

import type { HarnessAdapter, HookLane } from '../harness/port';
import { sessionAdapter, type HarnessRegistry } from '../harness/registry';
import { entryContext } from '../ledger/context';

import { createOriginGuard, secretEquals } from './http-guard';
import { ticketKeyFromPrompt } from './ticket-intent';

/**
 * The loopback endpoint Claude Code's hooks report session status to (HIVE-62).
 *
 * ## Why a socket at all
 *
 * Claude Code's hook system offers a `command` handler and an `http` handler.
 * `command` would mean shipping a helper script, resolving its path inside a
 * packaged app, and paying a process spawn per event per session — for events
 * that arrive several times per turn across a fleet of sessions. `http` is one
 * POST to a port the app already owns.
 *
 * ## Why that is safe
 *
 * A listening socket inside a desktop app deserves suspicion, so three things
 * are true of this one and are enforced below rather than documented:
 *
 * 1. It binds **`127.0.0.1`** unless a user opts out in the config
 *    (`receiver.bind`, HIVE-134) — and when they do, the header says so for as
 *    long as it is true, and the guards in {@link reject} stop being belt and
 *    braces and start being the only thing between this socket and the network.
 * 2. It requires a **per-session token**, keyed off a per-launch secret that
 *    is generated at start and never leaves this file — not on the
 *    {@link Receiver} interface, not in an environment variable, not in the
 *    generated config, not in a log line. What a session is handed, and what
 *    the settings file and the environment of the PTYs it spawned carry, is
 *    {@link tokenFor} applied to that one session's own id (HIVE-112) — so a
 *    session that leaks its token hands over only its own identity, not
 *    every other session's.
 * 3. It answers a **closed set of ten paths** — the hook event, the status
 *    line's metrics (HIVE-79), `/done`, the boot-ready signal, a ledger post and
 *    a ledger read (HIVE-111), the agents directory (HIVE-127), `POST /mcp`
 *    (HIVE-130), and the projects directory and the PR lookup (HIVE-173) — and
 *    reads a **capped body** on each, so nothing about it is a general-purpose
 *    server.
 *
 * Its authority is correspondingly wider than it once was: a valid POST can
 * still move a status dot or record usage percentages, but the ledger paths
 * let a known session id append to the shared log — post, ask, answer, claim,
 * release, done, failed, event, handoff — and read it back. `from` is always
 * the caller's own session header, never a value the body supplies, and
 * `Ledger.append` (`electron/main/ledger/index.ts`) is the one place that
 * decides what a party may write; this file only authenticates the caller and
 * forwards. There is still no command surface here to reach.
 *
 * ## Why a failure to bind is not an error
 *
 * A machine that refuses the bind — a sandbox, a hostile firewall, a port
 * exhaustion — must still be able to run sessions. Status falls back to
 * `activity.ts`'s pty inference, which is what shipped before this story. A
 * session never fails to start because status reporting is unavailable.
 */

export interface ReceiverOptions {
  /** Called for each valid, correlated hook event. */
  onEvent: (event: HookStatusEvent) => void;
  /**
   * A prompt named a ticket the user intends to work on (HIVE-78).
   *
   * A separate callback rather than a field on {@link HookStatusEvent}, for the
   * reason `onCleared` is separate: this is not a status. `UserPromptSubmit`
   * always means `working` and only sometimes carries an intent, so folding the
   * two would put an optional key on every tick of the busiest event here.
   */
  onTicketIntent: (event: HookTicketIntentEvent) => void;
  /**
   * A name derived from the session's **first** prompt (first-prompt naming).
   *
   * Separate from {@link onTicketIntent} even though both read the same event,
   * because they answer different questions and disagree on purpose: a ticket
   * association demands work intent around the key ("work on ABC-123" claims it,
   * "the PR for ABC-123 broke CI" does not), while a *name* takes any key it can
   * see. Folding them together would force one rule to serve both, and the
   * stricter rule would leave most sessions unnamed to avoid a harm a label
   * cannot do.
   *
   * Fired **at most once per conversation** — see the first-prompt set in
   * `createReceiver`. Nothing here forwards the prompt itself; the derivation
   * happens in this process and only the resulting name leaves it.
   */
  onPromptName: (entityId: string, name: string) => void;
  /**
   * The session's conversation ended by `/clear`, and its pty is still running.
   *
   * A separate callback rather than a widened {@link HookStatusEvent}, because
   * this is not a status: nothing about the agent's moment-to-moment state
   * changed, a boundary was crossed. Conflating the two is what made the first
   * version of `SessionEnd` handling lock users out of live sessions.
   */
  onCleared: (entityId: string) => void;
  /**
   * A main-agent plan op (HIVE-179, HIVE-238). Session path only, whole
   * bodies only, never a subagent's. A separate callback for the reason
   * `onTicketIntent` is one: a plan is not a status.
   */
  onPlan: (update: PlanUpdate) => void;
  /**
   * A main-agent PostToolUse of a file-editing tool (HIVE-201), whole or
   * truncated: `tool_name` survives the cut, and main re-reads the transcript
   * itself. Optional, so a host without changed files ignores edits.
   */
  onFileTool?: (entityId: string) => void;
  /**
   * A session reported its context and rate-limit usage (HIVE-79).
   *
   * Arrives on a second path from Claude Code's status line rather than from a
   * hook — see `metrics-contract.ts`. A separate callback for the reason
   * `onTicketIntent` is one: it is not a status, and folding it in would put an
   * optional payload on every tick of the busiest event here.
   */
  onMetrics: (entityId: string, metrics: SessionMetrics) => void;
  /**
   * The session declared itself finished — `/done` (HIVE-93).
   *
   * A separate callback for the reason every other one here is separate, and
   * more so: this is not an observation at all. Every other path in this file
   * reports something Claude Code saw; this one reports something a *person*
   * decided, either by typing `/done` or by writing a skill that hands off to
   * it. It is the only input the app has that can honestly produce `done`.
   */
  onDone: (entityId: string) => void;
  /**
   * Claude is up — the shell has finished whatever it was doing (HIVE-101).
   *
   * Arrives from a `SessionStart` **command** hook, because the http one on
   * that event does not arrive; see `readyCommand`. Like `onDone` it carries no
   * payload: the request itself is the message.
   *
   * Fires at most usefully once, but is **not** guaranteed to fire once. A
   * `/clear` starts a new Claude session inside the same pty and produces
   * another `SessionStart`, so the handler on the other side has to be
   * idempotent — a session that is already up cannot become more up.
   */
  onReady: (entityId: string) => void;
  /**
   * A party asked to read the ledger (HIVE-111).
   *
   * `caller` is the session id off `x-hive-session`, never the body — the same
   * discipline `onLedgerPost` follows and for the same reason.
   */
  onLedgerRead: (caller: string, query: LedgerReadQuery) => LedgerSnapshot;
  /**
   * A party asked to append to the ledger (HIVE-111).
   *
   * `request` has already had any `from` in the body stripped by
   * {@link parseLedgerPostBody} — the caller supplies it from the header.
   */
  onLedgerPost: (
    caller: string,
    request: Omit<LedgerPostRequest, 'from'>,
  ) => LedgerResult;
  /**
   * A party asked who else is here (HIVE-127).
   *
   * `caller` is the session id off `x-hive-session`, never the body — the same
   * discipline `onLedgerRead` and `onLedgerPost` follow, and the reason the
   * tool behind this route takes no arguments at all.
   *
   * Async, alone among the handlers on this server, and deliberately: the
   * directory is read from disk on every call rather than cached, which is
   * what makes an agent written a moment ago discoverable without a restart.
   * Everything else here answers from memory.
   */
  onAgentsList: (caller: string) => Promise<AgentsDirectory>;
  /**
   * The config's projects, as an agent may see them (HIVE-173). Synchronous,
   * because the config is already in memory. Optional with an empty default:
   * a receiver composed without a config (the live suites) has no projects,
   * and that is an answer.
   */
  onProjectsList?: (caller: string) => ProjectsDirectory;
  /**
   * Flip one project's auto-merge (retro B), answering the directory
   * `onProjectsList` answers, read after the write. Throw
   * `ProjectAutoMergeRefused` to refuse with a reason the model reads.
   * Optional; the default refuses, since "not wired" must never read as done.
   */
  onProjectAutoMerge?: (caller: string, request: ProjectAutoMergeRequest) => ProjectsDirectory;
  /**
   * Split a side topic off the calling session into a new one (#369). Throw
   * `SessionSplitRefused` to refuse with a reason the model reads. Optional;
   * the default refuses, since "not wired" must never read as spawned.
   */
  onSessionSplit?: (caller: string, request: SessionSplitRequest) => SessionSplitReply;
  /**
   * One PR from the GitHub sweep (HIVE-173). Optional for the same reason;
   * the default says the integration is not wired rather than "no such PR".
   */
  onPrLookup?: (caller: string, lookup: PrLookup) => Promise<PrLookupReply>;
  /**
   * Merge one PR (HIVE-409), `mcp__hive__pr_merge`'s action. The fence decided consent before the call
   * arrived. Optional for the same reason; the default merges nothing and says why.
   */
  onPrMerge?: (caller: string, request: PrMergeRequest) => Promise<PrMergeReply>;
  /**
   * The Jira tools (HIVE-174), optional for the reason the two above are. The
   * default answers every call with a `JiraResult` refusal naming the cause,
   * so a model told "not wired" does not go looking for a missing ticket.
   */
  onJira?: JiraToolHandlers;
  /** Whether an entity id is a session this app actually has. */
  knowsSession: (entityId: string) => boolean;
  /**
   * Whether an entity id is an **agent** this app has a definition for
   * (HIVE-115).
   *
   * Separate from {@link ReceiverOptions.knowsSession} rather than folded into
   * it. An agent and a session are disjoint id spaces, and the difference has
   * consequences downstream: an agent must not produce a `session:status` push
   * and must not reach the session history. Keeping the two questions apart is
   * what makes that a matter of which callback matched, rather than a branch
   * somewhere later that a future story can forget to write.
   *
   * Nothing about the token changes for it: a token is
   * `HMAC(launchSecret, entityId)` and an agent name is a legal entity id, so
   * the only thing that ever stood between an agent's `Stop` and this receiver
   * was the question this answers.
   */
  knowsAgent: (entityId: string) => boolean;
  /**
   * Which adapter reads a session's hook body (HIVE-236), passed in because only the
   * sessions closure knows what an entity is. Optional: without it every body is read by
   * `sessionAdapter()`, which wrote every hook setting there is in phase 1.
   */
  harnesses?: HarnessRegistry;
  /**
   * A hook event from an agent's headless turn (HIVE-115).
   *
   * The agent-space twin of {@link ReceiverOptions.onEvent}, and deliberately
   * not the same callback. What a session's event goes on to do — move a
   * status dot, write a history record, close a `/done` — is meaningless for a
   * name with no pty behind it, and *harmful* for it: a `session:status` push
   * for an id the fleet has never heard of is a row the user cannot explain.
   * With two callbacks the guarantee is structural. There is no path from an
   * agent's POST to `onEvent`, so there is none to any of that either.
   */
  onAgentEvent: (event: HookAgentEvent) => void;
  /** Overridable for tests; `0` asks the OS for any free port. */
  port?: number;
  /**
   * The address to listen on. Defaults to `127.0.0.1` (HIVE-134).
   *
   * A plain value, not a getter: a socket that is already listening cannot be
   * moved, so re-reading this would promise a rebind that never happens.
   * Changing it takes effect at the app's next launch, which is what Settings
   * tells the user.
   */
  host?: string;
  /**
   * Origins the guard admits. Empty refuses every request that carries one.
   *
   * Also a plain value: it is read on the same config pass as {@link host} and
   * the two describe one decision.
   */
  allowedOrigins?: readonly string[];
  /**
   * Every hostname a container may reach this machine by (HIVE-134; widened
   * from a single alias in the follow-up review).
   *
   * A getter, because this can change under a config reload or a folder
   * change — it is the same set `ipc/index.ts` already keeps live for
   * `knownAgents`. **A single alias is not enough.** This app has supported
   * a project's `container.hostAlias` and an agent's `container.host_alias`
   * diverging from the global one since HIVE-133/137, and each one that does
   * writes its own generated hook/status/MCP files addressing this receiver
   * by *that* alias — so the `Host` header a session actually sends can be
   * any of them, not only the global setting. A guard that checked one alias
   * 403'd every session running under a diverged one, silently, because the
   * generated hooks are `curl -s -o /dev/null 2>/dev/null`. `guard()` tests
   * membership in the whole set for exactly that reason.
   */
  hostAliases?: () => ReadonlySet<string>;
}

export interface Receiver {
  /**
   * Bind and start serving. Resolves to the URL, or `null` if the bind failed.
   *
   * Never rejects: see the note above on why a failure here is not fatal.
   */
  start(): Promise<string | null>;
  /**
   * The token a session named `entityId` must present (HIVE-112).
   *
   * A keyed derivation — `HMAC-SHA256(launchSecret, entityId)`, hex — of a
   * secret that is minted once per receiver and never leaves this module: it
   * is not a field here, not an environment variable, not written to the
   * generated config, not logged. Two calls with the same `entityId` on the
   * same receiver always agree, which is what lets `reject` recompute the
   * expected token from a request's own session header instead of looking one
   * up in a map — there is no map, so there is nothing to grow or evict as
   * sessions come and go.
   */
  tokenFor(entityId: string): string;
  /**
   * The token a run named `run` must present beside its id (HIVE-184).
   * `HMAC-SHA256(launchSecret, "run:" + run)`, hex: the same secret as
   * {@link Receiver.tokenFor}, over disjoint inputs, so a run id can never be
   * presented as a session id and inherit that session's token.
   */
  runToken(run: string): string;
  /**
   * The grants a live agent run may exercise over `POST /mcp` (HIVE-137).
   *
   * The stdio host reads `HIVE_GRANTS` from its own environment; there is no
   * environment on this side of an HTTP call, so `runs.ts` registers the same
   * list here under the run id every request already carries in `x-hive-run`,
   * and clears it when the run closes. A caller with no registered run — a
   * pty session, a stale run — keeps the empty list, so `approve` fails closed
   * for it exactly as before.
   */
  readonly grants: {
    /** `owner` is the agent the run belongs to; a caller that is not it gets `[]`. */
    set(run: string, owner: string, grants: readonly string[]): void;
    delete(run: string): void;
  };
  /** The URL hooks should POST to, or `null` before a successful start. */
  readonly url: string | null;
  /**
   * The URL the injected status line POSTs usage to, or `null` (HIVE-79).
   *
   * Same socket and same token as {@link Receiver.url}; a different path
   * because the bodies are unrelated shapes.
   */
  readonly metricsUrl: string | null;
  /**
   * The URL `/done`'s body POSTs to, or `null` (HIVE-93).
   *
   * Same socket and same token as {@link Receiver.url}. Read by the skills
   * runtime, which bakes it into the generated skill exactly as the status line
   * script bakes {@link Receiver.metricsUrl} — see `harness/claude-code/done-skill.ts` for
   * why that beats a third environment variable.
   */
  readonly doneUrl: string | null;
  /**
   * Where a starting session reports that Claude is up (HIVE-101).
   *
   * Same socket and same token as {@link Receiver.url}. Baked into the
   * generated settings file's `SessionStart` command hook, the way
   * {@link Receiver.metricsUrl} is baked into the status line script — a
   * session is handed the URL it should call rather than being told to
   * discover one.
   */
  readonly readyUrl: string | null;
  /**
   * The scheme and authority alone, or `null` before a successful start
   * (HIVE-112).
   *
   * Every other URL on this interface is a *path* — `url` is `origin +
   * HOOK_PATH`, and the same shape holds for `metricsUrl`, `doneUrl` and
   * `readyUrl` — because each names one fixed route this receiver serves and
   * the caller that reads it never appends anything of its own.
   *
   * The MCP host is different: it is handed a base and builds its own
   * request paths from `@shared/ledger-contract` (`LEDGER_POST_PATH`,
   * `LEDGER_READ_PATH`), because a single client speaks to more than one
   * route. Handing it `url` instead would have it POST to
   * `…/hook/ledger/read`, a path this server never registers — so this is a
   * distinct field rather than a reuse of `url` with the last segment
   * trimmed off by a caller.
   */
  readonly origin: string | null;
  /**
   * The host `listen()` actually succeeded with, or `null` when nothing is
   * listening — before a successful start, after a failed one, or after
   * {@link Receiver.stop} (HIVE-134).
   *
   * The configured bind (`receiver.bind.host`) says what *will* be bound at
   * the next launch; this says what *is* bound right now, and the two can
   * disagree for the rest of a running session — toggling the settings
   * switch rewrites the config file and its snapshot instantly, but the
   * listening socket this receiver already opened cannot be moved, only
   * closed. A security indicator that cares whether the process is currently
   * reachable off-loopback has to read this field, not the config.
   *
   * Set in the same `listen` success callback that sets {@link Receiver.origin}
   * and {@link Receiver.url} — but, deliberately, from `address.address`
   * (Node's own report of what got bound), not from the `host` local those two
   * fields use. `origin` and `url` are what this app *announces*, and have to
   * stay the literal string the socket was told to bind, or every dependent
   * URL points somewhere nothing dials. This field answers a different
   * question — what did the kernel actually hand back — and `host` can lie
   * about it: `localhost`, or a `/etc/hosts` entry pointing a hostname at a
   * loopback address, both read as non-loopback to a string check like
   * `isLoopbackHost` while the socket that bound is loopback-only. See the
   * fuller comment at the `listen` call site. Cleared everywhere `origin` and
   * `url` are cleared, for the same reason: a bind failure or a `stop()` means
   * nothing is listening, and this field exists to say exactly that.
   */
  readonly boundHost: string | null;
  stop(): Promise<void>;
}

/**
 * What a handler may answer with.
 *
 * Every route before HIVE-111 replied with a bare status and nothing else, so
 * a `number` stays the whole answer for those. The ledger routes have to hand
 * back a snapshot, and a refusal has to hand back a reason a *model* can read —
 * so they return a body, and the union is what lets both shapes share one
 * dispatch.
 */
type Reply = number | { status: number; json: unknown };

/** What the Jira routes answer when nothing composed them (HIVE-174). */
const JIRA_NOT_WIRED: JiraToolHandlers = (() => {
  const refused = <T,>(): Promise<JiraResult<T>> =>
    Promise.resolve({
      ok: false,
      error: { kind: 'bad-query', message: 'the Jira integration is not wired to this receiver' },
    });
  return { get: refused, transition: refused, comment: refused, users: refused };
})();

interface Route {
  readonly path: string;
  /** Bytes buffered before the body is drained; see the `data` handler. */
  readonly cap: number;
  /**
   * May be async (HIVE-127).
   *
   * The agents route is, because the directory is read from disk per call;
   * `/mcp` (HIVE-130) and the PR lookup (HIVE-173) are, because they wait on
   * a handler. Everything that answers from memory stays synchronous: the
   * union is a widening for what needs it, not an invitation.
   */
  readonly handle: (
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated: boolean,
  ) => Reply | Promise<Reply>;
}

const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * Whether `caller` may see this ledger entry (HIVE-111 review finding 3).
 *
 * Applied to the *result* of `onLedgerRead`, independent of whatever the query
 * asked for — `to` stays usable as an ordinary filter a caller can narrow its
 * own view with, but naming another party in it must never widen what comes
 * back. `entry.to === undefined` is a broadcast; `entry.from === caller`
 * covers the asker reading its own thread, whose entries are addressed
 * `to: overmind` rather than to itself, so forcing `to === caller` upstream
 * would hide a party's own questions from it.
 *
 * Lives here, in the receiver, rather than in whatever implements
 * `onLedgerRead` — the caller's identity is known at this layer regardless of
 * how the ledger is wired in, so the guarantee holds no matter what the next
 * task does on the other side of that callback.
 */
const visibleTo = (caller: string, entry: { from: string; to?: string }): boolean =>
  entry.to === caller || entry.to === undefined || entry.from === caller;

export function createReceiver(options: ReceiverOptions): Receiver {
  const {
    onEvent,
    onTicketIntent,
    onPromptName,
    onCleared,
    onPlan,
    onFileTool,
    onMetrics,
    onDone,
    onReady,
    onLedgerRead,
    onLedgerPost,
    onAgentsList,
    onProjectsList = () => ({ projects: [] }),
    onProjectAutoMerge = () => {
      throw new ProjectAutoMergeRefused(
        'auto-merge switching is not wired to this receiver; nothing was changed',
      );
    },
    onSessionSplit = () => {
      throw new SessionSplitRefused('splitting is not wired to this receiver; nothing was spawned');
    },
    onPrLookup = () =>
      Promise.resolve({ pr: null, reason: 'the GitHub integration is not wired to this receiver' }),
    onPrMerge = () =>
      Promise.resolve({ merged: false as const, reason: 'merging is not wired to this receiver; nothing was merged' }),
    onJira = JIRA_NOT_WIRED,
    knowsSession,
    knowsAgent,
    harnesses,
    onAgentEvent,
    port = 0,
    host = '127.0.0.1',
    allowedOrigins = [],
    hostAliases = () => new Set([DEFAULT_RECEIVER.hostAlias]),
  } = options;

  const guard = createOriginGuard({ allowedOrigins, host, hostAliases });

  /**
   * Background-task kinds already reported, so the warning is **once per kind
   * per receiver** rather than once per `Stop`.
   *
   * Per receiver rather than per module: a module-level set would make the
   * first test that triggers it silence every test after, which is the shape
   * of a fixture that passes for the wrong reason. It also keeps this file
   * free of mutable module state, which nothing else here has.
   */
  const warnedTaskTypes = new Set<string>();

  /**
   * Conversations whose first prompt has already been read.
   *
   * The whole point of naming from a prompt is that it is the **first** one: the
   * name should say why the session exists, not what it drifted onto by turn
   * 170. That is exactly the failure Claude's own `ai-title` has, so a rule that
   * re-derived on every prompt would reproduce it with extra steps.
   *
   * ## Keyed by the conversation, not by the session
   *
   * A session id outlives the conversations inside it, and the two boundaries
   * that start a new one look nothing like each other: `/clear` announces itself
   * with a `SessionEnd`, and a **restart** does not announce itself here at all —
   * main kills the pty and spawns a fresh `claude`, which no hook reports. Keyed
   * by entity id, a restarted session would carry the previous generation's mark
   * for the life of the process and never be named from a prompt again.
   *
   * Claude's own conversation id is the thing that actually changes at both
   * boundaries — a `/clear` and a restart each mint a new one — so it is the
   * honest key. The entity id is the fallback for a payload that carried no
   * `session_id`, and `SessionEnd{clear}` still clears that fallback, which is
   * the only case it can still matter for.
   *
   * Per receiver rather than per module, for the reason {@link warnedTaskTypes}
   * gives: module state would let one test silence the next.
   */
  const promptedSessions = new Set<string>();

  /**
   * What identifies the conversation a hook fired in, best available.
   *
   * The uuid is globally unique, so it needs no entity qualifier; the fallback
   * does, or two sessions with no uuid would share one mark.
   */
  const conversationKey = (entityId: string, sessionUuid: unknown): string =>
    typeof sessionUuid === 'string' && sessionUuid !== ''
      ? `uuid:${sessionUuid}`
      : `entity:${entityId}`;
  const noteUnknownTaskType = (type: string): void => {
    if (warnedTaskTypes.has(type)) return;
    warnedTaskTypes.add(type);
    console.warn(
      `[hive] ignoring an unrecognised background task type: ${type}.` +
        ' A session running one reports plain idle, with no "script" detail —' +
        ' see liveBackgroundShellIds in electron/main/harness/claude-code/hooks.ts.',
    );
  };

  /**
   * Minted once per receiver and never returned from this function — see the
   * {@link tokenFor} doc on {@link Receiver} for why. `randomUUID` is used here
   * only as a convenient source of high-entropy randomness, not because the
   * result is ever compared as a uuid.
   */
  const launchSecret = randomUUID();

  /** HMAC-SHA256(launchSecret, entityId), hex — see {@link Receiver.tokenFor}. */
  const tokenFor = (entityId: string): string =>
    createHmac('sha256', launchSecret).update(entityId).digest('hex');

  /**
   * A run's token (HIVE-184). Prefixed so a run id can never be presented as a
   * session id and inherit that session's token: same secret, disjoint inputs.
   */
  const runToken = (run: string): string =>
    createHmac('sha256', launchSecret).update(`run:${run}`).digest('hex');

  let server: Server | null = null;
  let url: string | null = null;
  /**
   * The scheme and authority, kept so {@link Receiver.metricsUrl} can name the
   * second path without re-deriving a port from a string it just built.
   */
  let origin: string | null = null;
  /** The host `listen()` succeeded with, or `null` — see {@link Receiver.boundHost}. */
  let boundHost: string | null = null;

  /**
   * One MCP read cursor per caller, for the lifetime of this receiver.
   *
   * See {@link handlersFor} for why the cursor is what is kept rather than the
   * handler set. Cleared with the server, so a restart starts every caller
   * fresh — matching the stdio host, whose cursor dies with its process.
   */
  const mcpCursors = new Map<string, CursorStore>();

  /**
   * The cap on that map.
   *
   * Generous against any real fleet — a machine with this many *distinct*
   * callers alive at once is not a case this app has — and small enough that a
   * caller id space that somehow grows without bound cannot turn a cursor into
   * a leak.
   */
  const MCP_CURSOR_MAX = 256;
  /**
   * Per-run grants for `approve` over HTTP (HIVE-137) — see
   * {@link Receiver.grants}. Keyed by run rather than by session because two
   * task runs of one agent can be live at once with different one-shot
   * grants. Bounded like `mcpCursors`, for the same reason: the key space is
   * every run id ever minted, and a run that crashed before `close()` cleared
   * it must not hold a slot forever.
   */
  const runGrants = new Map<string, { owner: string; grants: readonly string[] }>();
  const RUN_GRANTS_MAX = 256;

  /**
   * Token, entity id, and "is this an identity this app still has".
   *
   * Shared by every path because they all need exactly this and in this order —
   * and because a second endpoint that checked two of the three would be the
   * kind of drift a reviewer has to notice rather than the compiler.
   *
   * "An identity this app has" is **two** registers since HIVE-115: the pty
   * sessions, and the agents `~/.hive/agents` holds a definition for. Both post
   * here, both authenticate identically — a token is
   * `HMAC(launchSecret, entityId)` and an agent name is a legal entity id — and
   * both are refused when the app has never heard of them. What differs is what
   * each may reach afterwards, which is {@link rejectUnlessSession}'s and the
   * hook route's business rather than this function's.
   *
   * Answers the status to return, or `null` when the request may proceed.
   */
  function reject(
    headers: Record<string, string | string[] | undefined>,
  ): number | null {
    // Before identity, so a status code leaks nothing about who exists.
    const misrouted = guard(headers);
    if (misrouted !== null) return misrouted;

    const entityId = headers[HOOK_HEADER_SESSION];
    if (typeof entityId !== 'string' || entityId === '') return 400;

    /**
     * The presented token must be the one derived for *this* session id, not
     * merely a token this receiver minted for someone else (HIVE-112).
     *
     * **Timing-safe since HIVE-134.** It was not, and the justification was
     * written down: "a derived secret on a loopback socket, where an attacker
     * able to time the comparison is already running as this user". That premise
     * died with `receiver.bind` — the socket is no longer loopback by
     * construction, so the compare has to hold on its own without a claim about
     * who can reach it. It is applied unconditionally rather than only on a
     * widened bind, because a guard that engages on a config no user has set is
     * a guard nothing exercises.
     *
     * Length is checked first, and separately: `timingSafeEqual` **throws** on
     * buffers of unequal length, and the presented value is attacker-controlled.
     * A throw here is not a crash — the per-request `try`/`catch` around every
     * handler answers `500` for that one request and the receiver, and every
     * other session, carries on — but a wrong-length token would then answer
     * `500` instead of `403`, which tells a caller the app is broken when it
     * was merely refused, and loses the refusal this route owes it. The leak
     * that check admits is the length of a 64-character constant, which is
     * already public.
     */
    const presented = headers[HOOK_HEADER_TOKEN];
    if (typeof presented !== 'string') return 403;
    if (!secretEquals(presented, tokenFor(entityId))) return 403;

    /**
     * An unknown identity is refused rather than remembered.
     *
     * Neither register outlives anything here: if the app has neither a pty nor
     * an agent definition under this name, the event is about something that
     * has already gone, and creating state for it would leak an entry per stale
     * hook forever.
     */
    if (!knowsSession(entityId) && !knowsAgent(entityId)) return 404;

    return null;
  }

  /**
   * The hook route says 204 where every other route says 4xx (HIVE-138).
   *
   * Measured (`hook-contract.ts`, the HIVE-136 note): a non-2xx from a hook is
   * drawn on the user's screen, on every prompt, and its body discarded. The
   * refusals {@link reject} computes are still refusals, and nothing behind
   * them runs; but the one that fires on a healthy session, a hook still in
   * flight after its session left the registry, is not something the user
   * should read about in their terminal. So the hook route alone answers 204
   * and says so here, once per status and identity rather than once per
   * event, since a stale session posts a burst.
   *
   * The set is capped, because its keys are the caller's to choose: a
   * loopback process minting session ids would otherwise grow it forever.
   * Past the cap it starts over, at the price of one repeated line.
   */
  const REFUSED_HOOKS_MAX = 256;
  const refusedHooks = new Set<string>();
  function refusedHook(
    status: number,
    headers: Record<string, string | string[] | undefined>,
  ): number {
    const who = headers[HOOK_HEADER_SESSION];
    const name = typeof who === 'string' && who !== '' ? who : '(no session)';
    const key = `${status}:${name}`;
    if (!refusedHooks.has(key)) {
      if (refusedHooks.size >= REFUSED_HOOKS_MAX) refusedHooks.clear();
      refusedHooks.add(key);
      console.warn(`[hooks] hook from ${name} refused (${status}); answered 204`);
    }
    return 204;
  }

  /**
   * The entry a marker names, rendered for the model, or nothing (HIVE-138).
   *
   * Resolved only among entries addressed to the caller and of a kind a nudge
   * carries. A session typing another party's ref reads nothing, exactly as
   * {@link visibleTo} keeps the read route honest. A `post` resolves only when
   * it is addressed to the caller, the same check `deliver.ts` makes before it
   * writes one; a broadcast post was never nudged and reads nothing.
   *
   * The answer's ask is looked up the way `deliver.ts` does, for its ref and
   * the asker's own `meta.intent`, and then held to {@link visibleTo} like
   * everything else this receiver hands a caller. An answer may be addressed
   * to a third party (`Ledger.append` keeps an answer's `to` as sent), and
   * that party is owed the answer, not the question behind it: without the
   * gate, the context would read it a ref it never saw and an intent that is
   * not its own. An ask is also checked for openness, so a marker re-typed
   * after the ask closed does not tell the model to answer it.
   */
  function markerContext(caller: string, token: string): string | undefined {
    const snapshot = onLedgerRead(caller, { to: caller });
    const mine = snapshot.entries.filter(
      (entry) =>
        entry.to === caller &&
        (entry.kind === 'ask' || entry.kind === 'answer' || entry.kind === 'post'),
    );
    const resolved = resolveRef(mine, token);
    if (resolved.kind !== 'found') return undefined;
    const entry = mine.find((candidate) => candidate.id === resolved.id);
    if (entry === undefined) return undefined;
    if (entry.kind === 'post') return entryContext(entry);
    if (entry.kind === 'ask') {
      return entryContext(entry, { open: snapshot.openAsks.some((ask) => ask.id === entry.id) });
    }
    const ask =
      entry.thread === undefined
        ? undefined
        : onLedgerRead(caller, { thread: entry.thread }).entries.find(
            (candidate) => candidate.kind === 'ask' && visibleTo(caller, candidate),
          );
    return entryContext(entry, { ask });
  }

  /**
   * {@link reject}, and then "and it must be a **session**" (HIVE-115).
   *
   * Three routes here are session-only in a way the hook route and the ledger
   * routes are not. `/metrics` reports a status line that `claude -p` never
   * runs; `/done` and `/ready` both end in a `session:*` push about a terminal
   * on the fleet. An agent has no terminal, so every one of those is either
   * inert or a row the user cannot account for — and "inert" is not a property
   * to rely on from over here, since it is enforced in `sessions/index.ts` and
   * could stop being true without this file noticing.
   *
   * A named layer rather than a line inside each handler, so that which id
   * space a route serves is visible at its first statement, and a route added
   * later has to choose one on purpose.
   */
  function rejectUnlessSession(
    headers: Record<string, string | string[] | undefined>,
  ): number | null {
    const refusal = reject(headers);
    if (refusal !== null) return refusal;

    // Narrowed by `reject`, which refused every non-string case above.
    return knowsSession(headers[HOOK_HEADER_SESSION] as string) ? null : 404;
  }

  /**
   * A status line reported (HIVE-79).
   *
   * Nothing like the hook path below, and the difference is the point: there is
   * no event vocabulary, no truncation recovery, and no prefix regex. A status
   * line payload is small, fixed and entirely scalar, so a body that did not
   * parse is simply a 400 — there is no partial reading of it worth having.
   */
  function handleMetrics(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated: boolean,
  ): number {
    const refusal = rejectUnlessSession(headers);
    if (refusal !== null) return refusal;

    const entityId = headers[HOOK_HEADER_SESSION] as string;
    // A harness that reports no status line has no such route (HIVE-239).
    const adapter = readerFor('session', entityId);
    if (!adapter.capabilities.meters) return 404;

    /*
      A truncated status line body is not a payload this endpoint is for — see
      METRICS_MAX_BODY_BYTES. Answered 204 rather than 413 for the reason the
      hook path drains rather than refuses: the reply is visible in the user's
      session, and nothing the app does with these numbers is worth a red line
      in a terminal.
    */
    if (truncated) return 204;

    const metrics = adapter.meters(body);
    if (metrics === null) return 400;

    onMetrics(entityId, metrics);
    return 204;
  }

  /**
   * A party read the log (HIVE-111).
   *
   * POST, not GET, and that is not an accident of taste: this server has never
   * parsed a query string and every route on it is POST-only. A read whose
   * arguments arrive as a JSON body needs no method routing and no parser, and
   * `LedgerReadQuery` crosses the wire as itself.
   */
  function handleLedgerRead(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated: boolean,
  ): Reply {
    const refusal = reject(headers);
    if (refusal !== null) return refusal;

    // Same discipline as the write route's own check, and the same reason:
    // the caller reading this is a model, and "413, over the transport cap"
    // is something it can act on. "400, unexpected end of JSON input" is not.
    if (truncated) {
      return { status: 413, json: { reason: `body exceeds ${HOOK_MAX_BODY_BYTES} bytes` } };
    }

    const caller = headers[HOOK_HEADER_SESSION] as string;
    let query: LedgerReadQuery;
    try {
      query = parseLedgerReadQuery(body === '' ? {} : JSON.parse(body));
    } catch (cause) {
      return { status: 400, json: { reason: describeCause(cause) } };
    }

    /*
      Queried with no limit, so nothing is trimmed before the caller's
      visibility is known. `onLedgerRead` (via `Ledger.read`) would otherwise
      take the newest `limit` entries over the *whole* ledger and hand back a
      set `visibleTo` then narrows — which can discard an entry addressed to
      this caller in favour of ones addressed elsewhere, with nothing to
      signal the truncation. The limit is applied below, after filtering,
      against what the caller can actually see.
    */
    const { limit, ...unbounded } = query;
    const snapshot = onLedgerRead(caller, unbounded);
    const visible: LedgerSnapshot = {
      // Identity-locked here rather than trusted from `onLedgerRead`, so a
      // query's own `to` can never widen what a caller is shown — see
      // `visibleTo`.
      entries: keepNewest(
        snapshot.entries.filter((entry) => visibleTo(caller, entry)),
        limit,
      ),
      openAsks: snapshot.openAsks.filter((entry) => visibleTo(caller, entry)),
      claims: snapshot.claims,
    };
    return { status: 200, json: visible };
  }

  /**
   * The three Jira routes (HIVE-174) share one shape: refuse, cap, parse,
   * answer. Jira's own refusals travel inside the 200 as a `JiraResult`; only
   * the transport's are HTTP statuses, and a thrown error is a fixed sentence
   * for the reason `/agents` gives one.
   */
  async function handleJira<T>(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated: boolean,
    parse: (input: unknown) => T,
    run: (request: T) => Promise<unknown>,
  ): Promise<Reply> {
    const refusal = reject(headers);
    if (refusal !== null) return refusal;

    if (truncated) {
      return { status: 413, json: { reason: `body exceeds ${JIRA_TOOL_MAX_BYTES} bytes` } };
    }

    let request: T;
    try {
      request = parse(body === '' ? {} : JSON.parse(body));
    } catch (cause) {
      return { status: 400, json: { reason: describeCause(cause) } };
    }

    try {
      return { status: 200, json: await run(request) };
    } catch {
      return { status: 500, json: { reason: 'Jira could not be reached through this receiver' } };
    }
  }

  const handleJiraGet: Route['handle'] = (headers, body, truncated) =>
    handleJira(headers, body, truncated, parseJiraIssueRequest, (request) => onJira.get(request));
  const handleJiraTransition: Route['handle'] = (headers, body, truncated) =>
    handleJira(headers, body, truncated, parseJiraTransitionByName, (request) =>
      onJira.transition(request),
    );
  /**
   * `/jira/comment` (HIVE-174), marked for an agent (HIVE-216).
   *
   * The caller is the authenticated header, never the body: an id the app
   * knows as an agent and not as a session — the test `/hook` routes by — is
   * an agent, and its comment carries `via`. A session caller, the person's
   * own terminal, posts as itself.
   */
  const handleJiraComment: Route['handle'] = (headers, body, truncated) => {
    const caller = headers[HOOK_HEADER_SESSION];
    const agent =
      typeof caller === 'string' && knowsAgent(caller) && !knowsSession(caller) ? caller : undefined;
    return handleJira(headers, body, truncated, parseAddJiraCommentRequest, (request) =>
      agent === undefined ? onJira.comment(request) : onJira.comment(request, { agent }),
    );
  };
  const handleJiraUsers: Route['handle'] = (headers, body, truncated) =>
    handleJira(headers, body, truncated, parseJiraUsersRequest, (request) => onJira.users(request));

  /** `/projects` (HIVE-173): the caller is the header, the body is unread. */
  function handleProjects(headers: Record<string, string | string[] | undefined>): Reply {
    const refusal = reject(headers);
    if (refusal !== null) return refusal;

    const caller = headers[HOOK_HEADER_SESSION] as string;
    try {
      return { status: 200, json: onProjectsList(caller) };
    } catch {
      // A sentence, as `/agents` gives one: a bare 500 leaves the model nothing to read.
      return { status: 500, json: { reason: 'the projects could not be read' } };
    }
  }

  /**
   * `/projects/auto-merge` (retro B): a two-field body, the caller from the
   * header. A `ProjectAutoMergeRefused` is a 409 carrying its sentence; any
   * other throw is a fixed one, as `/pr` answers, since it could quote a path.
   */
  function handleProjectAutoMerge(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated: boolean,
  ): Reply {
    const refusal = reject(headers);
    if (refusal !== null) return refusal;

    if (truncated) {
      return { status: 413, json: { reason: `body exceeds ${PROJECT_AUTO_MERGE_MAX_BYTES} bytes` } };
    }

    const caller = headers[HOOK_HEADER_SESSION] as string;
    let request: ProjectAutoMergeRequest;
    try {
      request = parseProjectAutoMergeRequest(body === '' ? {} : JSON.parse(body));
    } catch (cause) {
      return { status: 400, json: { reason: describeCause(cause) } };
    }

    try {
      return { status: 200, json: onProjectAutoMerge(caller, request) };
    } catch (cause) {
      if (cause instanceof ProjectAutoMergeRefused) {
        return { status: 409, json: { reason: cause.message } };
      }
      return {
        status: 500,
        json: { reason: 'auto-merge could not be changed; call projects to see where it stands' },
      };
    }
  }

  /**
   * `/sessions/split` (#369): **sessions only**. An agent has no terminal and
   * no conversation a person is watching, so there is nothing for it to split,
   * and its token must not be able to spawn sessions. The caller is the header,
   * never the body: the parent is whoever is asking.
   */
  function handleSessionSplit(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated: boolean,
  ): Reply {
    const refusal = rejectUnlessSession(headers);
    if (refusal !== null) return refusal;

    if (truncated) {
      return { status: 413, json: { reason: `body exceeds ${SESSION_SPLIT_MAX_BYTES} bytes` } };
    }

    const caller = headers[HOOK_HEADER_SESSION] as string;
    let request: SessionSplitRequest;
    try {
      request = parseSessionSplitRequest(body === '' ? {} : JSON.parse(body));
    } catch (cause) {
      return { status: 400, json: { reason: describeCause(cause) } };
    }

    try {
      return { status: 200, json: onSessionSplit(caller, request) };
    } catch (cause) {
      if (cause instanceof SessionSplitRefused) {
        return { status: 409, json: { reason: cause.message } };
      }
      return { status: 500, json: { reason: 'the split could not be started; nothing was spawned' } };
    }
  }

  /** `/pr` (HIVE-173): a small JSON body, parsed by the shared guard. */
  async function handlePr(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated: boolean,
  ): Promise<Reply> {
    const refusal = reject(headers);
    if (refusal !== null) return refusal;

    if (truncated) {
      return { status: 413, json: { reason: `body exceeds ${PR_LOOKUP_MAX_BYTES} bytes` } };
    }

    const caller = headers[HOOK_HEADER_SESSION] as string;
    let lookup: PrLookup;
    try {
      lookup = parsePrLookup(body === '' ? {} : JSON.parse(body));
    } catch (cause) {
      return { status: 400, json: { reason: describeCause(cause) } };
    }

    try {
      return { status: 200, json: await onPrLookup(caller, lookup) };
    } catch {
      // A fixed sentence, as `/agents` answers: a `gh` failure can quote a path.
      return { status: 500, json: { reason: 'the pull request could not be looked up' } };
    }
  }

  /** `/pr/merge` (HIVE-409): one merge, parsed by the shared guard; `gh`'s refusal rides in the 200. */
  async function handlePrMerge(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated: boolean,
  ): Promise<Reply> {
    const refusal = reject(headers);
    if (refusal !== null) return refusal;

    if (truncated) {
      return { status: 413, json: { reason: `body exceeds ${PR_MERGE_MAX_BYTES} bytes` } };
    }

    const caller = headers[HOOK_HEADER_SESSION] as string;
    let request: PrMergeRequest;
    try {
      request = parsePrMerge(body === '' ? {} : JSON.parse(body));
    } catch (cause) {
      return { status: 400, json: { reason: describeCause(cause) } };
    }

    try {
      return { status: 200, json: await onPrMerge(caller, request) };
    } catch {
      // A fixed sentence, as `/pr` answers: a thrown error can quote a path.
      return { status: 500, json: { reason: 'the pull request could not be merged; read its state before trying again' } };
    }
  }

  /**
   * A party asked who else is here (HIVE-127).
   *
   * The body is ignored entirely — the tool behind this takes no arguments,
   * and the caller is the authenticated header. A body naming a `from` is not
   * refused, merely unread: there is nothing here for it to influence, which
   * is a stronger guarantee than stripping it would be.
   *
   * The only async handler on this server. The directory is read from disk per
   * call rather than cached, which is the whole of the "a newly written agent
   * is discoverable on the next wake" promise.
   */
  async function handleAgents(
    headers: Record<string, string | string[] | undefined>,
  ): Promise<Reply> {
    const refusal = reject(headers);
    if (refusal !== null) return refusal;

    // Narrowed by `reject`, which refused every non-string case above.
    const caller = headers[HOOK_HEADER_SESSION] as string;

    try {
      return { status: 200, json: await onAgentsList(caller) };
    } catch {
      /*
        Reported, never swallowed into an empty list. "There is nobody else
        here" is a legitimate answer this route gives, so a failed read that
        returned `{ agents: [] }` would be indistinguishable from it — and the
        model would conclude it has no peers and stop looking, which is exactly
        the silence this whole story exists to end.

        A fixed sentence, and **not** `describeCause` as the ledger routes use:
        this reason is read by a model and lands in its transcript, and the
        failures reachable from here are filesystem errors whose `message`
        carries an absolute path (`EACCES … scandir '/Users/<someone>/…'`). The
        directory's whole contract is that it discloses names, descriptions and
        grants — no paths, no env. Deriving the text from the cause would make
        that true only for as long as every fs call underneath happens to be
        caught individually, which is a property no test asserts and no
        reviewer would notice going away.
      */
      return {
        status: 500,
        json: {
          reason:
            'the agent directory could not be read. This is a fault in the Hive, not in your request — report it and carry on without delegating.',
        },
      };
    }
  }

  /**
   * A party wrote to the log (HIVE-111).
   *
   * `from` is taken from the header and the body's is discarded by the guard —
   * a party cannot post as another party.
   */
  function handleLedgerPost(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated: boolean,
  ): Reply {
    const refusal = reject(headers);
    if (refusal !== null) return refusal;

    /*
      Refused, not drained. The hook path drains an oversized body because
      losing a `waiting` flag is worse than a silent truncation; here the
      caller is a tool waiting on a result, and a write it believes succeeded
      but that was quietly cut in half is the worse failure.
    */
    if (truncated) {
      return { status: 413, json: { reason: `body exceeds ${HOOK_MAX_BODY_BYTES} bytes` } };
    }

    const caller = headers[HOOK_HEADER_SESSION] as string;
    let request: Omit<LedgerPostRequest, 'from'>;
    try {
      request = parseLedgerPostBody(JSON.parse(body));
    } catch (cause) {
      return { status: 400, json: { reason: describeCause(cause) } };
    }

    /*
      A run id is a claim, and it routes (HIVE-184): lanes send an answer to the
      conversation of the run that asked. So a write that names a run must carry
      that run's token, from the spawn env or the header the MCP route forwards.
      Refused whole: nothing is stamped, nothing is written.
    */
    const run = request.meta?.['run'];
    if (run !== undefined) {
      const presented = headers[HOOK_HEADER_RUN_TOKEN];
      if (
        typeof run !== 'string' ||
        typeof presented !== 'string' ||
        !secretEquals(presented, runToken(run))
      ) {
        return { status: 403, json: { reason: 'the run id does not match its token' } };
      }
    }

    const result = onLedgerPost(caller, request);
    if (!result.ok) return { status: result.status, json: { reason: result.reason } };
    return { status: 200, json: { id: result.id, ref: result.ref } };
  }

  /**
   * The MCP endpoint (HIVE-130).
   *
   * ## Why this is a route and not a second server
   *
   * The tools a containerised `claude` needs are the ones the stdio host
   * already serves, and everything they are allowed to do is already decided by
   * the three handlers above. So this route does not reach for `Ledger`: it
   * builds a {@link ReceiverClient} whose three methods **call those handlers**
   * with the request's own headers and a synthesized body, then unwrap the
   * `Reply`. That is the same contract `mcp-host/client.ts` implements over a
   * socket, minus the socket.
   *
   * The alternative — an in-process client that called `Ledger.append`
   * directly — reads like the shorter path and silently skips four things that
   * do not live in the ledger: `handleLedgerRead`'s caller-visibility filter
   * (which is what stops one session reading another's entries), the `from`
   * stamping in `hooks/index.ts`, `parseLedgerPostBody`'s discarding of a
   * body-supplied `from`, and the agents directory, which `Ledger` has never
   * heard of. Every one of those is a bug this app has already fixed once.
   *
   * ## What the transport owes the spec
   *
   * Streamable HTTP, single-response flavour. Four requirements are met here
   * and nowhere else:
   *
   * - A request gets one JSON object back, not an SSE stream. The spec permits
   *   either and obliges the client to support both.
   * - A **notification** — no `id` — is `202 Accepted` with no body, which is
   *   why this returns a bare `202` rather than a `{ status, json }`: the
   *   object arm of {@link Reply} always writes a body.
   * - `GET` is `405`, handled in the dispatcher. A bare `404` there would tell
   *   a client there is no endpoint at all and send it off to the deprecated
   *   HTTP+SSE transport.
   * - A **present** `Origin` is refused, and still is here even though `reject`
   *   now runs an allowlist for every route (HIVE-134). The two are not redundant:
   *   the spec makes refusing a browser-supplied origin a MUST for this transport,
   *   and this route's legitimate callers are `claude` processes, none of which
   *   sends one. So a value a user allowlisted for their own dev server is
   *   admitted on `/ready` and refused here, which is the stricter reading and the
   *   right one for the route that can call tools.
   */
  async function handleMcp(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated: boolean,
  ): Promise<Reply> {
    /*
      First, and by hand: nothing in the dispatcher authenticates a route. Every
      handler on this server calls `reject` itself, and one that forgot would be
      wide open — see the routes table.
    */
    const refusal = reject(headers);
    if (refusal !== null) return refusal;

    /*
      Stricter than `reject`'s allowlist, deliberately: any `Origin` at all is a
      refusal here, listed or not. A request that carries one came from something
      with a browser's request model attached, which is what the DNS-rebinding
      warning is about, and nothing that legitimately calls a tool on this route
      has one.
    */
    if (headers['origin'] !== undefined) return 403;

    // Refused rather than drained, for `handleLedgerPost`'s reason: the caller
    // is a tool waiting on a result, and a call quietly cut in half is worse
    // than one that failed.
    if (truncated) {
      return { status: 413, json: { reason: `body exceeds ${MCP_MAX_BODY_BYTES} bytes` } };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch (cause) {
      return { status: 400, json: { reason: describeCause(cause) } };
    }

    /*
      A shape check, not just a parse. `null`, `5`, `"x"` and `[]` are all valid
      JSON and none is a JSON-RPC message: `null` would throw on the destructure
      inside `handleMessage` and surface as a bare 500, and the other three
      destructure to all-`undefined`, land on the notification branch, and be
      swallowed as a 202. Both are worse than saying what was wrong.
    */
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { status: 400, json: { reason: 'body must be a single JSON-RPC message object' } };
    }

    const reply = await handleMessage(parsed as JsonRpcRequest, handlersFor(headers));

    // `null` is the notification case — see the spec note above.
    return reply === null ? 202 : { status: 200, json: reply };
  }

  /**
   * One handler set per request, over a cursor that outlives it (HIVE-130).
   *
   * `createToolHandlers` keeps a read cursor whose whole purpose is the
   * undirected drain's high-water mark, and it is documented as living for the
   * length of a *session* — true by construction over stdio, where `claude`
   * starts one host and keeps it. A request is not a process, so this route has
   * to supply that lifetime itself or the cursor is `undefined` on arrival every
   * time and every drain re-reads the newest page.
   *
   * Only the cursor is kept. Memoising the handler set would capture the first
   * request's headers in its client, and `handleMessage` awaits — so a second
   * request from the same session could interleave and be answered against the
   * first one's identity. Rebuilding from the headers actually presented is what
   * makes that impossible.
   *
   * `grants` come from {@link Receiver.grants} by the run id in `x-hive-run`
   * (HIVE-137), and are `[]` for everyone else — which is not a stub: the stdio
   * host reads `HIVE_GRANTS` from its environment, and `envFor` never sets that
   * for a pty session either, so an empty list is exactly what an interactive
   * session gets on both transports, and `approve` fails closed for both.
   */
  function handlersFor(
    headers: Record<string, string | string[] | undefined>,
  ): RpcHandlers {
    const caller = headers[HOOK_HEADER_SESSION] as string;

    let store = mcpCursors.get(caller);
    if (store === undefined) {
      store = createCursorStore();
      /*
        Bounded, because the key space is not: an agent name is a legal caller
        and definitions come and go. Insertion-ordered, so the oldest key is the
        first one — evicting it costs that caller one re-read of the newest
        page, which is precisely the cost of never having had a cursor.
      */
      if (mcpCursors.size >= MCP_CURSOR_MAX) {
        const oldest = mcpCursors.keys().next();
        if (!oldest.done) mcpCursors.delete(oldest.value);
      }
      mcpCursors.set(caller, store);
    }

    /*
      By run id **and** owner. A run id is not a secret — it is on every hook
      payload and every ledger entry the run writes — so a lookup by id alone
      would let any authenticated caller present a sibling run's id and
      inherit its one-shot grants. The caller's identity is what `reject`
      already authenticated; the registration says which agent it was minted
      for; the two must agree.
    */
    const run = headers[HOOK_HEADER_RUN];
    const registered = typeof run === 'string' && run !== '' ? runGrants.get(run) : undefined;
    const grants = registered !== undefined && registered.owner === caller ? registered.grants : [];

    return createToolHandlers(clientFor(headers), grants, store);
  }

  /**
   * A {@link ReceiverClient} that calls this server's own handlers.
   *
   * The headers are the *caller's*, forwarded whole, so `reject` runs again
   * inside each handler and arrives at the same identity this route already
   * authenticated. That second check is deliberate rather than wasteful: it
   * means no future edit can reach a ledger handler through here without an
   * identity, and it keeps these three call sites indistinguishable from the
   * HTTP ones they mirror.
   */
  function clientFor(
    headers: Record<string, string | string[] | undefined>,
  ): ReceiverClient {
    const run = headers[HOOK_HEADER_RUN];

    /** A handler's `Reply`, as a value or a throw the tools already catch. */
    const unwrap = <T,>(reply: Reply): T => {
      if (typeof reply === 'number') throw new ReceiverError(reply, `the Hive refused the request (${reply})`);
      if (reply.status !== 200) {
        const { reason } = reply.json as { reason?: unknown };
        throw new ReceiverError(
          reply.status,
          typeof reason === 'string' && reason !== ''
            ? reason
            : `the Hive refused the request (${reply.status})`,
        );
      }
      return reply.json as T;
    };

    return {
      read: async (query) =>
        unwrap<LedgerSnapshot>(handleLedgerRead(headers, JSON.stringify(query), false)),

      post: async (request) => {
        /*
          Stamped here, over whatever the model put in `meta`, exactly as
          `mcp-host/client.ts` does before its body leaves the process. It is
          the only thing that lets main tell one run's asks from a concurrent
          neighbour's, so it cannot be a value the model chose.
        */
        const stamped =
          typeof run === 'string' && run !== ''
            ? { ...request, meta: { ...(request.meta ?? {}), run } }
            : request;

        return unwrap<{ id: string; ref?: string }>(
          handleLedgerPost(headers, JSON.stringify(stamped), false),
        );
      },

      agents: async () => unwrap<AgentsDirectory>(await handleAgents(headers)),
      projects: async () => unwrap<ProjectsDirectory>(handleProjects(headers)),
      projectAutoMerge: async (request) =>
        unwrap<ProjectsDirectory>(handleProjectAutoMerge(headers, JSON.stringify(request), false)),
      sessionSplit: async (request) =>
        unwrap<SessionSplitReply>(handleSessionSplit(headers, JSON.stringify(request), false)),
      pr: async (lookup) =>
        unwrap<PrLookupReply>(await handlePr(headers, JSON.stringify(lookup), false)),
      prMerge: async (request) =>
        unwrap<PrMergeReply>(await handlePrMerge(headers, JSON.stringify(request), false)),
      jiraGet: async (request) =>
        unwrap<JiraResult<JiraToolIssue>>(
          await handleJiraGet(headers, JSON.stringify(request), false),
        ),
      jiraTransition: async (request) =>
        unwrap<JiraResult<JiraToolTransitionReply>>(
          await handleJiraTransition(headers, JSON.stringify(request), false),
        ),
      jiraComment: async (request) =>
        unwrap<JiraResult<JiraComment>>(
          await handleJiraComment(headers, JSON.stringify(request), false),
        ),
      jiraUsers: async (request) =>
        unwrap<JiraResult<JiraUser[]>>(await handleJiraUsers(headers, JSON.stringify(request), false)),
    };
  }

  /**
   * A session declared itself finished (HIVE-93).
   *
   * The shortest handler here by a wide margin, and that is the design rather
   * than an omission: there is no body to parse, no event vocabulary, and no
   * payload the app could disagree with. `reject` has already established that
   * the token is right, the entity id is well-formed, and the app still has
   * this session — which is the whole of what `/done` needs to be trusted.
   *
   * The **request itself is the message**. Everything the app does next — arm
   * the finish, write `/exit\r` at the end of the turn, record `done` rather
   * than `terminated` — is `sessions/index.ts`'s, because that is where the pty
   * lives. This file's job ends at "a real session said so".
   */
  function handleDone(
    headers: Record<string, string | string[] | undefined>,
  ): number {
    const refusal = rejectUnlessSession(headers);
    if (refusal !== null) return refusal;

    onDone(headers[HOOK_HEADER_SESSION] as string);
    return 204;
  }

  /**
   * Claude is up (HIVE-101).
   *
   * `handleDone`'s twin, and deliberately its equal in brevity: no body, no
   * event vocabulary, nothing to disagree with. `reject` has already proved the
   * token and that the app still has this session, which is the whole of what
   * this needs to be trusted.
   *
   * What the app does next — lift the boot overlay, stop the timeout — belongs
   * to the session layer. This file's job ends at "a real session said so".
   */
  function handleReady(
    headers: Record<string, string | string[] | undefined>,
  ): number {
    const refusal = rejectUnlessSession(headers);
    if (refusal !== null) return refusal;

    onReady(headers[HOOK_HEADER_SESSION] as string);
    return 204;
  }

  /**
   * The adapter that reads this hook's body (HIVE-236).
   *
   * An agent's run is not an entity session, so the registry has nothing to say about it;
   * its hooks were written by `sessionAdapter().prepare.agentSettings`, so that is who reads
   * them. A session with no harness is only reachable in the window after its pty exits.
   * In phase 1 every hook setting is `sessionAdapter()`'s, so it reads that too; with a second
   * harness this becomes a refusal.
   */
  function readerFor(lane: HookLane, entityId: string): HarnessAdapter {
    if (lane === 'agent' || harnesses === undefined) return sessionAdapter();
    const harness = harnesses.harnessOf(entityId);
    return harness === undefined ? sessionAdapter() : harnesses.adapterFor(harness);
  }

  function handle(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    truncated = false,
  ): Reply {
    const refusal = reject(headers);
    if (refusal !== null) return refusedHook(refusal, headers);

    // Narrowed by `reject`, which refused every non-string case above.
    const entityId = headers[HOOK_HEADER_SESSION] as string;

    /**
     * The two id spaces part **here**, before a field of the payload is read
     * (HIVE-115).
     *
     * Everything below this line belongs to a session, and an agent's body is
     * read on the agent lane, whose only effect is `onAgentEvent`. That is the
     * guarantee, and it is positional: there is no arrangement of the payload,
     * no event name and no later edit to the parsing below that can carry an
     * agent-named event into
     * `onEvent`, `onTicketIntent` or `onCleared`.
     *
     * A session wins a collision. The registers are disjoint in practice —
     * `sess-07` is not a folder in `~/.hive/agents` — but were they ever not,
     * the session is the one with a pty, a status dot and a history record that
     * have to stay truthful.
     */
    const lane: HookLane = !knowsSession(entityId) && knowsAgent(entityId) ? 'agent' : 'session';
    const adapter = readerFor(lane, entityId);
    const reading = adapter.readHook({ lane, entityId, body, truncated });
    if (reading.malformed) return refusedHook(400, headers);
    for (const type of reading.unknownTaskTypes ?? []) noteUnknownTaskType(type);

    let reply: Reply = 204;
    for (const effect of reading.effects) {
      switch (effect.kind) {
        case 'agent':
          onAgentEvent(effect.event);
          break;
        case 'status':
          onEvent(effect.event);
          break;
        case 'cleared':
          /*
            A cleared terminal is a fresh conversation, so its next prompt is a
            first prompt again. Only the entity-id fallback needs clearing: a
            `/clear` mints a new conversation id, so a uuid-keyed mark already
            belongs to the conversation that just ended and can never match the
            new one.
          */
          promptedSessions.delete(conversationKey(entityId, undefined));
          onCleared(entityId);
          break;
        case 'plan':
          // A plan is a view: a throw in it must not cost the session the status after it.
          try {
            onPlan(effect.update);
          } catch (cause) {
            console.error(
              effect.update.op.kind === 'plan-file-reread'
                ? '[hive] onPlan threw; the plan missed one re-read:'
                : '[hive] onPlan threw; the plan missed one call:',
              cause,
            );
          }
          break;
        case 'file-edit':
          try {
            onFileTool?.(entityId);
          } catch (cause) {
            console.error('[hive] onFileTool threw; changed files missed one edit:', cause);
          }
          break;
        case 'prompt': {
          /**
           * A marker is not the user's prompt (HIVE-138).
           *
           * It is the line `deliver.ts` wrote, and what it names is answered here
           * as context, whole, in the body of this very response. Nothing else
           * about the prompt applies: it carries no ticket, it names nothing
           * (`sessionNameFromPrompt('📒 a12')` would call the session `a12`), and
           * it does not spend the first-prompt mark, so the user's own first
           * prompt still names the session. It does count as the session working,
           * which is what the turn it starts is.
           */
          const marker = effect.text === undefined ? undefined : parseLedgerMarker(effect.text);
          if (marker !== undefined) {
            const context = markerContext(entityId, marker);
            if (context !== undefined) reply = { status: 200, json: adapter.contextReply(context) };
            break;
          }
          if (effect.text !== undefined) {
            const key = ticketKeyFromPrompt(effect.text);
            if (key !== null) onTicketIntent({ entityId, key, source: 'prompt' });
          }
          /**
           * The first prompt names the session.
           *
           * ## Marked on the event, not on the text
           *
           * Marked as seen whether or not a name came out of it, and whether or not
           * the text was even readable. A greeting is still the first prompt, and so
           * is a 256 KB paste whose body truncated past `prompt` — re-reading until
           * some prompt happened to be nameable is "name from whatever prompt looks
           * nameable", which is the defect wearing the fix's clothes. The row waits
           * for Claude's title instead, exactly as it did before.
           *
           * That is why the mark is taken on `UserPromptSubmit` itself rather than
           * inside the `typeof prompt === 'string'` branch above: a truncated first
           * prompt left the mark unset, and the *second* prompt then named the
           * session — the late-prompt defect, reintroduced by an edge case.
           */
          const conversation = conversationKey(entityId, effect.conversation);
          if (!promptedSessions.has(conversation)) {
            promptedSessions.add(conversation);
            const name = effect.text === undefined ? undefined : sessionNameFromPrompt(effect.text);
            if (name !== undefined) onPromptName(entityId, name);
          }
          break;
        }
      }
    }
    return reply;
  }

  return {
    tokenFor,
    runToken,

    grants: {
      set(run, owner, grants) {
        if (runGrants.size >= RUN_GRANTS_MAX && !runGrants.has(run)) {
          const oldest = runGrants.keys().next();

          if (!oldest.done) runGrants.delete(oldest.value);
        }
        runGrants.set(run, { owner, grants: [...grants] });
      },
      delete(run) {
        runGrants.delete(run);
      },
    },

    get url() {
      return url;
    },

    get origin() {
      return origin;
    },

    get boundHost() {
      return boundHost;
    },

    get metricsUrl() {
      return origin === null ? null : `${origin}${METRICS_PATH}`;
    },

    get doneUrl() {
      return origin === null ? null : `${origin}${DONE_PATH}`;
    },

    get readyUrl() {
      return origin === null ? null : `${origin}${READY_PATH}`;
    },

    start() {
      return new Promise<string | null>((resolve) => {
        /*
          Ten paths now, and still nothing resembling a general-purpose
          server: the set is closed, every one of them is POST-only, each has
          its own body cap sized to the document it expects, and each
          authenticates on POST through the one `reject` that also decides
          whether the request was addressed to this app at all — a `GET` never
          reaches it, or any handler: `/mcp`'s is 405 straight out of the
          dispatcher, below, before `reject` is ever called. A request that is
          none of these paths at all is 404 without reading a byte.
        */
        const routes: readonly Route[] = [
          { path: HOOK_PATH, cap: HOOK_MAX_BODY_BYTES, handle },
          { path: METRICS_PATH, cap: METRICS_MAX_BODY_BYTES, handle: handleMetrics },
          /*
            `/done` and `/ready` expect no body at all, so their cap is zero:
            the first byte of one marks the request truncated and every byte
            after it is dropped on the floor. Neither handler reads it, so a
            caller that sends something anyway is answered normally rather than
            refused — the same "drain, do not refuse" discipline the hook path
            takes, for the same reason. Nothing a session sends here should be
            able to produce a red line in the user's terminal.
          */
          { path: DONE_PATH, cap: 0, handle: (headers) => handleDone(headers) },
          { path: READY_PATH, cap: 0, handle: (headers) => handleReady(headers) },
          { path: LEDGER_POST_PATH, cap: HOOK_MAX_BODY_BYTES, handle: handleLedgerPost },
          { path: LEDGER_READ_PATH, cap: HOOK_MAX_BODY_BYTES, handle: handleLedgerRead },
          /*
            Cap zero, because the route reads no body at all (HIVE-127): the
            tool takes no arguments and the caller is the header. Bytes past
            the cap are drained rather than refused, exactly as `/done` and
            `/ready` treat theirs.
          */
          { path: AGENTS_PATH, cap: 0, handle: (headers) => handleAgents(headers) },
          // HIVE-173: the two workflow lookups, one bodiless and one bounded.
          { path: PROJECTS_PATH, cap: 0, handle: (headers) => handleProjects(headers) },
          // Retro B: the auto-merge switch, two fields under a kilobyte.
          {
            path: PROJECT_AUTO_MERGE_PATH,
            cap: PROJECT_AUTO_MERGE_MAX_BYTES,
            handle: handleProjectAutoMerge,
          },
          // #369: a split, sessions only, a topic and an optional brief.
          { path: SESSION_SPLIT_PATH, cap: SESSION_SPLIT_MAX_BYTES, handle: handleSessionSplit },
          { path: PR_PATH, cap: PR_LOOKUP_MAX_BYTES, handle: handlePr },
          // HIVE-409: the merge, a subject and a body under 32 KB.
          { path: PR_MERGE_PATH, cap: PR_MERGE_MAX_BYTES, handle: handlePrMerge },
          // HIVE-174: the Jira tools, one route each, one cap.
          { path: JIRA_GET_PATH, cap: JIRA_TOOL_MAX_BYTES, handle: handleJiraGet },
          { path: JIRA_TRANSITION_PATH, cap: JIRA_TOOL_MAX_BYTES, handle: handleJiraTransition },
          { path: JIRA_COMMENT_PATH, cap: JIRA_TOOL_MAX_BYTES, handle: handleJiraComment },
          { path: JIRA_USERS_PATH, cap: JIRA_TOOL_MAX_BYTES, handle: handleJiraUsers },
          { path: MCP_PATH, cap: MCP_MAX_BODY_BYTES, handle: handleMcp },
        ];

        const created = createServer((req, res) => {
          const route = routes.find((candidate) => candidate.path === (req.url ?? ''));

          /**
           * `GET /mcp` is `405`, not `404` — the one exception to the
           * POST-only rule below (HIVE-130).
           *
           * The Streamable HTTP spec has the MCP endpoint serve both methods,
           * and says a server offering no SSE stream answers the `GET` with
           * `405 Method Not Allowed`. The distinction is not pedantry: a client
           * that gets `404` here concludes there is no endpoint at this URL and
           * falls back to the deprecated HTTP+SSE transport, which this server
           * does not speak either.
           */
          if (req.method === 'GET' && route !== undefined && route.path === MCP_PATH) {
            // `Allow` is required on a 405 (RFC 9110) and is the point here:
            // this branch exists so a client can tell "wrong method" from "no
            // endpoint", and the header is what names the right one.
            res.writeHead(405, { allow: 'POST' }).end();
            return;
          }

          if (req.method !== 'POST' || route === undefined) {
            res.writeHead(404).end();
            return;
          }
          const cap = route.cap;

          let body = '';
          let bytes = 0;
          let truncated = false;
          /**
           * One decoder for the whole request, not `chunk.toString('utf8')`
           * per chunk.
           *
           * A TCP chunk boundary falls wherever the kernel put it, which can
           * be in the middle of a multi-byte character. Decoding each chunk on
           * its own turns that one character into two replacement characters,
           * one at the end of a chunk and one at the start of the next. That
           * was survivable while the only field ever read here was an ASCII
           * `hook_event_name` in the first few hundred bytes; a ledger body is
           * up to 16 KB of agent-written markdown that is appended to a file
           * nothing ever edits, so the corruption would be permanent.
           * `StringDecoder` holds the partial sequence back until the bytes
           * that complete it arrive.
           */
          const decoder = new StringDecoder('utf8');

          req.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            /**
             * Past the cap the body is **drained, not refused** — on every
             * route but the ledger's write, which refuses instead; see
             * `handleLedgerPost`.
             *
             * Refusing with 413 was wrong in the one case that matters most.
             * A `PermissionRequest` carries `tool_input`, which for a Write or
             * an Edit is a whole file — so the biggest payloads belong to
             * exactly the event that produces `waiting`, the state the entire
             * attention model exists for. Rejecting it meant a large edit never
             * raised the flag and printed a hook failure in the user's session
             * instead.
             *
             * Only `hook_event_name` is ever read, and it sits in the first few
             * hundred bytes, so the prefix is kept and the rest is discarded as
             * it arrives. The heap cost is the cap, not the payload.
             */
            if (bytes > cap) {
              truncated = true;
              return;
            }
            body += decoder.write(chunk);
          });

          req.on('end', () => {
            // Flushes a trailing incomplete sequence, if the body ended
            // mid-character, as a single replacement character rather than
            // dropping it.
            body += decoder.end();
            /*
              A `void`ed async IIFE rather than an async listener (HIVE-127).
              Node ignores a listener's returned promise, so a rejection inside
              an `async () => {}` here would surface as an unhandled rejection
              instead of a reply. Awaiting inside the try keeps an async
              handler's failure landing in the same 500 the synchronous ones
              already do.
            */
            void (async () => {
              let reply: Reply;
              try {
                reply = await route.handle(req.headers, body, truncated);
              } catch {
                /**
                 * A throw here must not take the app down. An uncaught
                 * exception in a request handler is an `uncaughtException` on
                 * the main process, which would turn a malformed hook into a
                 * crashed desktop app.
                 */
                reply = 500;
              }
              if (typeof reply === 'number') {
                res.writeHead(reply).end();
                return;
              }
              res
                .writeHead(reply.status, { 'content-type': 'application/json' })
                .end(JSON.stringify(reply.json));
            })();
          });
        });

        created.on('error', () => {
          /**
           * Only a *bind* failure clears the handles.
           *
           * `error` also fires on a live server, and clearing `server` there
           * would leave `stop()` with nothing to close and the socket listening
           * for the rest of the process's life. `resolve` is idempotent, so a
           * later error simply does nothing.
           */
          if (server === null) {
            url = null;
            origin = null;
            boundHost = null;
            resolve(null);
          }
        });

        created.listen(port, host, () => {
          const address = created.address();
          if (address === null || typeof address === 'string') {
            resolve(null);
            return;
          }
          server = created;
          /*
            The same `host` the socket was given, never a re-spelling of it. The
            literal used to appear twice — here and in `listen` above — and the
            pair had to move together or this would announce an address nothing
            was listening on, taking `metricsUrl`, `doneUrl` and `readyUrl` with
            it.
          */
          origin = `http://${host}:${address.port}`;
          url = `${origin}${HOOK_PATH}`;
          /*
            `address.address`, not `host` — this is `boundHost`'s one deliberate
            departure from the "never a re-spelling" rule just above, and for a
            different reason than that rule guards against. `origin` and `url`
            are what this app *announces*: a session's hooks, `/done`, the MCP
            host all have to dial the literal string this process was told to
            bind, so re-deriving that half from anything else is how those break.
            `boundHost` answers a different question — what did the kernel
            actually hand back — and `host` can lie about it: `localhost`
            resolves to a loopback address nothing outside this machine can
            reach, and a `/etc/hosts` entry can point a hostname at a loopback
            IP while `isLoopbackHost` (a string check, not a DNS lookup) has no
            way to know. `address.address` is Node's own answer to what got
            bound — already destructured on the line above for `address.port` —
            so the exposure chip built on it is telling the truth about the
            socket, not about the config that requested it.
          */
          boundHost = address.address;
          resolve(url);
        });
      });
    },

    stop() {
      return new Promise<void>((resolve) => {
        const running = server;
        if (running === null) {
          resolve();
          return;
        }
        server = null;
        url = null;
        origin = null;
        boundHost = null;
        // The stdio host's cursor dies with its process; this one dies with the
        // socket that served it, so a restart starts every caller fresh.
        mcpCursors.clear();
        // A run's grants outlive nothing either: the run that registered them
        // is being torn down with the socket, and a restart re-registers.
        runGrants.clear();
        running.close(() => resolve());
        /**
         * Keep-alive sockets would otherwise hold the close open past app quit.
         * Hooks are one-shot POSTs, so nothing is lost by dropping them.
         */
        running.closeAllConnections?.();
      });
    },
  };
}
