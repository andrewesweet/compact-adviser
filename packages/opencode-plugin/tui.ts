import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin/tui";
import { checkpoint, modelLimit, projectMessages } from "./lib/checkpoint.ts";
import { readSettings } from "./lib/config.ts";
import { DISABLE_ENV, disabledByEnv } from "./lib/disable.ts";
import { parseDotenvKey, resolveTypesafeApiKey } from "./lib/env.ts";
import {
  contextPressure,
  effectiveBudget,
  judge,
  qualifies,
  requestBody,
  typesafeEndpoint,
} from "./lib/judge.ts";
import {
  errorLogLine,
  loggedJudgeErrorKind,
  requestLogId,
  requestLogLine,
  requestLogPath,
  responseLogLine,
} from "./lib/log.ts";
import { parseProfile } from "./lib/profile.ts";
import { snapshot } from "./lib/snapshot.ts";
import {
  backoff,
  completeExchange,
  cooldownReason,
  initialState,
  type SessionState,
} from "./lib/state.ts";
import { judgeTransport } from "./lib/transport.ts";

type Phase =
  | { kind: "waiting" }
  | { kind: "gates" | "judging" | "auto"; controller: AbortController }
  | { kind: "none" | "hint" };
type Session = {
  phase: Phase;
  cooldown: SessionState;
  lastExecution: number;
  summaryID?: string;
  mode: "hint" | "auto";
};

export const HINT = "Good checkpoint. Run /compact.";

const MINIMUM_CONVERSATION_TOKENS = 20000;
const MESSAGE_PAGE = 200;

function dotenvKey(cwd: string): string | undefined {
  try {
    return parseDotenvKey(readFileSync(join(cwd, ".env"), "utf8"), "TYPESAFE_API_KEY");
  } catch {
    return undefined;
  }
}

function invalidate(session: Session, phase: Phase = { kind: "waiting" }) {
  if ("controller" in session.phase) session.phase.controller.abort();
  session.phase = phase;
}

export default {
  id: "compact-adviser-opencode-plugin",
  setup(context) {
    const disabled = () => disabledByEnv(process.env[DISABLE_ENV]);
    // Explicit server connections may point at a different machine's working directory.
    if (disabled() || process.argv.some((arg) => arg === "--server" || arg.startsWith("--server=")))
      return;

    const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
    const directory = join(configHome, "opencode", "compact-adviser");
    const settingsPath = join(directory, "settings.json");
    const sessions = new Map<string, Session>();
    const sessionState = (id: string) => {
      let session = sessions.get(id);
      if (!session) {
        session = {
          phase: { kind: "waiting" },
          cooldown: initialState(false, Date.now()),
          lastExecution: -1,
          mode: "hint",
        };
        sessions.set(id, session);
      }
      return session;
    };
    const visible = (id: string) => {
      const route = context.ui.router.current();
      return route.type === "session" && route.sessionID === id;
    };
    const isIdle = (id: string) =>
      visible(id) &&
      context.data.session.status(id) === "idle" &&
      !context.data.session.pending.list(id).length &&
      !context.data.session.permission.list(id)?.length &&
      !context.data.session.form.list(id)?.length &&
      !context.data.job.list(id).some((job) => job.kind === "subagent");

    const log = (id: string, line: string) => {
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        appendFileSync(requestLogPath(directory, id), line, { mode: 0o600 });
      } catch {
        // Optional diagnostics do not decide a verdict.
      }
    };

    async function settle(id: string, seq: number, executionEventID: string) {
      if (disabled() || !isIdle(id)) return;
      const info = context.data.session.get(id);
      if (!info || info.parentID || info.revert) return;
      const session = sessionState(id);
      if (seq <= session.lastExecution) return;
      session.lastExecution = seq;
      const controller = new AbortController();
      invalidate(session, { kind: "gates", controller });
      const current = () => !controller.signal.aborted && !disabled() && isIdle(id);
      const options = { signal: controller.signal };

      try {
        const settings = readSettings(settingsPath);
        const endpoint = typesafeEndpoint(process.env.TYPESAFE_BASE);
        if (settings.mode === "off" || endpoint === undefined) return;
        const sources = [
          process.env.TYPESAFE_API_KEY,
          settings.typesafeApiKey,
          dotenvKey(info.location.directory),
        ] as const;
        const key = resolveTypesafeApiKey(...sources).value?.trim();
        if (!key) return;

        const page = await context.client.message.list(
          { sessionID: id, limit: MESSAGE_PAGE, order: "desc" },
          options,
        );
        if (!current()) return;
        const turn = checkpoint(page.data.toReversed(), executionEventID);
        if (!turn) return;
        const now = Date.now();
        if (turn.summary && session.summaryID !== turn.summary.id) {
          session.summaryID = turn.summary.id;
          session.cooldown = initialState(true, now);
        }
        session.cooldown = completeExchange(session.cooldown, turn.tokens, now);
        if (
          turn.tokens < settings.minContextTokens ||
          cooldownReason(session.cooldown, turn.tokens, now)
        )
          return;

        const view = projectMessages(turn.tail);
        const { state, conversationTokens, checkpointText } = snapshot(
          view.messages,
          sources,
          view.hasImages,
          turn.summary?.summary,
          Boolean(page.cursor.next),
        );
        if (conversationTokens <= MINIMUM_CONVERSATION_TOKENS) return;
        const fingerprint = requestLogId(checkpointText);
        if (session.cooldown.lastHintKey === fingerprint) return;

        const profile = parseProfile(settings.profile);
        const models = context.data.location.model.list(info.location);
        const window = modelLimit(turn.latest, models ?? []);
        const pressure = contextPressure(turn.tokens, window, settings.contextBudgetTokens);
        const budget = effectiveBudget(window, settings.contextBudgetTokens);
        const body = settings.logRequests ? requestBody(state, profile) : undefined;
        if (body !== undefined) log(id, requestLogLine(body));
        session.phase = { kind: "judging", controller };
        const judgment = await judge(
          state,
          key,
          judgeTransport(endpoint, controller),
          profile,
        ).catch((error: unknown) => {
          if (session.phase.kind === "judging" && session.phase.controller === controller) {
            if (settings.logRequests) log(id, errorLogLine(loggedJudgeErrorKind(error), body));
            session.cooldown = backoff(session.cooldown, Date.now());
          }
          return undefined;
        });
        if (!judgment || !current()) return;
        if (body !== undefined)
          log(id, responseLogLine(body, judgment, pressure, undefined, profile, budget));
        session.cooldown = { ...session.cooldown, failures: 0, retryAfter: 0 };
        if (
          !qualifies(judgment, pressure, profile) ||
          JSON.stringify(readSettings(settingsPath)) !== JSON.stringify(settings)
        )
          return;

        if (session.mode === "auto") {
          // The queued endpoint never steers a turn that starts while the request is in flight.
          const pending = await context.client.session.inbox.list({ sessionID: id }, options);
          if (
            pending.length ||
            !current() ||
            session.mode !== "auto" ||
            JSON.stringify(readSettings(settingsPath)) !== JSON.stringify(settings)
          )
            return;
          session.phase = { kind: "auto", controller };
          await context.client.session.compact({ sessionID: id, delivery: "queue" }, options);
        } else {
          session.cooldown = {
            ...session.cooldown,
            lastHintAt: session.cooldown.completed,
            lastHintKey: fingerprint,
          };
          session.phase = { kind: "hint" };
          context.ui.toast.show({
            message: HINT,
            sessionID: id,
            variant: "warning",
            duration: 8000,
          });
        }
      } catch {
        // Host, settings and compaction errors resolve to silence.
      } finally {
        if ("controller" in session.phase && session.phase.controller === controller)
          session.phase = { kind: "none" };
      }
    }

    const stop = (id: string) => {
      const session = sessions.get(id);
      if (session) invalidate(session);
    };
    const dispose = [
      context.data.on("session.execution.started", (event) => stop(event.data.sessionID)),
      context.data.on("session.execution.failed", (event) => stop(event.data.sessionID)),
      context.data.on("session.execution.interrupted", (event) => stop(event.data.sessionID)),
      context.data.on("session.inbox.enqueued", (event) => stop(event.data.sessionID)),
      context.data.on("session.compaction.started", (event) => stop(event.data.sessionID)),
      context.data.on("session.deleted", (event) => {
        stop(event.data.sessionID);
        sessions.delete(event.data.sessionID);
      }),
      context.data.on("session.execution.succeeded", (event) => {
        void settle(event.data.sessionID, event.durable.seq, event.id);
      }),
    ];

    const active = () => {
      const route = context.ui.router.current();
      if (route.type !== "session" || disabled()) return;
      return { id: route.sessionID, session: sessionState(route.sessionID) };
    };
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "compact-adviser.auto",
          title: "Enable automatic compaction advice for this session",
          slash: { name: "compact-adviser-auto" },
          run: async () => {
            const target = active();
            if (!target) return;
            const confirmed = await context.ui.dialog.confirm({
              title: "Enable automatic compaction?",
              message:
                "Compact adviser can queue OpenCode’s lossy /compact for this session when a checkpoint qualifies. Enable until this TUI closes?",
            });
            if (!confirmed || disabled() || !visible(target.id)) return;
            invalidate(target.session);
            target.session.mode = "auto";
          },
        },
        {
          id: "compact-adviser.hint",
          title: "Use compaction hints for this session",
          slash: { name: "compact-adviser-hint" },
          run: () => {
            const target = active();
            if (!target) return;
            invalidate(target.session);
            target.session.mode = "hint";
          },
        },
        {
          id: "compact-adviser.snooze",
          title: "Snooze compaction advice for three exchanges",
          slash: { name: "compact-adviser-snooze" },
          run: () => {
            const target = active();
            if (!target) return;
            invalidate(target.session);
            target.session.cooldown.snoozeUntil = target.session.cooldown.completed + 4;
          },
        },
      ],
    }));

    return () => {
      for (const cleanup of dispose) cleanup();
      for (const session of sessions.values()) invalidate(session);
    };
  },
} satisfies Plugin.Definition;
