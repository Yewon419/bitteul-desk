import fastifyCors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import * as crypto from 'crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import Fastify from 'fastify';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AgentRuntime } from './agentRuntime.js';
import type { AgentStateStore } from './agentStateStore.js';
import type {
  AssetCache,
  ReloadAssetsSideEffect,
  SetHooksEnabledSideEffect,
} from './clientMessageHandler.js';
import { handleClientMessage } from './clientMessageHandler.js';
import {
  HOOK_API_PREFIX,
  MAX_HOOK_BODY_SIZE,
  PUSH_DONE_BODY_MAX_CHARS,
  WS_CLOSE_FORBIDDEN_ORIGIN,
  WS_CLOSE_UNAUTHORIZED,
} from './constants.js';
import { ConversationCache, readSessionCwd } from './conversationView.js';
import {
  type BoardPatch,
  DeskProfileError,
  MAX_BOARD_TEXT,
  readDeskProfile,
  updateDeskBoard,
} from './deskProfile.js';
import {
  DASHBOARD_MODES,
  type DashboardMode,
  DashboardSessionError,
  ManagedSessions,
  MEMBER_SESSION_PREFIX,
  resolveClaudeExecutable,
} from './managedSessions.js';
import { describeMedia, MAX_PREVIEW_BYTES, mediaType } from './mediaPreview.js';
import { type PhoneLink, qrSvg } from './phoneAccess.js';
import { PushNotifier } from './pushNotifier.js';
import { MAX_ROOM_TITLE, SceneState } from './sceneState.js';
import {
  DEFAULT_TEAM,
  MAX_TEAM_BUDGET_USD,
  MAX_TEAM_MEMBERS,
  MAX_TEAM_NAME,
  rosterProblem,
  TEAM_MODELS,
  type TeamRoster,
  TeamTemplates,
} from './teams.js';
import { openSessionInTerminal } from './terminalLaunch.js';
import type { AgentState } from './types.js';
import {
  type Attachment,
  isInsideUploads,
  MAX_UPLOAD_BYTES,
  messageContent,
  saveUpload,
  uploadsRoot,
} from './uploads.js';

/** Options for creating the HTTP + WebSocket server. */
export interface HttpServerOptions {
  /** true = VS Code embedded mode (ephemeral port, no static, quiet logging) */
  embedded: boolean;
  /** Host to bind to. Default: '127.0.0.1' */
  host?: string;
  /** Port to listen on. Default: 0 (auto-assign) */
  port?: number;
  /** Bearer auth token for hook and WebSocket endpoints */
  token: string;
  /** AgentStateStore for WebSocket broadcast piping */
  store: AgentStateStore;
  /** Shared agent lifecycle core (for toggle side effects + standalone restore). Optional in embedded mode. */
  runtime?: AgentRuntime;
  /** Path to SPA dist directory for static serving (standalone only) */
  staticDir?: string;
  /** Cached assets loaded at startup (standalone only) */
  assetCache?: AssetCache;
  /** Callback when a hook event is received */
  onHookEvent?: (providerId: string, event: Record<string, unknown>) => void;
  /** Invoked when setHooksEnabled is toggled via WebSocket. Standalone installs/uninstalls hooks here. */
  onSetHooksEnabled?: SetHooksEnabledSideEffect;
  /** Invoked when an external asset directory is added/removed. Standalone reloads + re-broadcasts assets here. */
  onReloadAssets?: ReloadAssetsSideEffect;
  /** Where the Bitteul scene arrangement is stored. Standalone defaults to ~/.pixel-agents. */
  sceneStateFile?: string;
  /** Where the user's desk profile (name, wall board) is read from. Defaults to ~/.pixel-agents. */
  deskProfileFile?: string;
  /** Where chat attachments are saved. Defaults to ~/.pixel-agents/uploads. */
  uploadsDir?: string;
  /** Phone links from `--phone`; empty when the server was started without it. */
  phoneLinks?: PhoneLink[];
}

/** Result of createHttpServer(). */
export interface HttpServerHandle {
  app: FastifyInstance;
  port: number;
}

const startTime = Date.now();

/**
 * Autostart redirects stdout into the log file. On a full disk pino's own stream rethrows the
 * failed write as an unhandled 'error' event and the whole server exits, so a log line that
 * cannot be written is dropped instead.
 */
const logDestination = {
  write(line: string): void {
    try {
      fs.writeSync(process.stdout.fd, line);
    } catch {
      // Nowhere left to report it: stderr goes to the same file.
    }
  },
};

/**
 * Create a Fastify server with hook endpoint, health check, and WebSocket support.
 *
 * All Fastify-specific code lives in this file. The rest of the server layer is
 * framework-agnostic. If Fastify is ever replaced, only this file changes.
 */
export async function createHttpServer(options: HttpServerOptions): Promise<HttpServerHandle> {
  const app = Fastify({
    logger: options.embedded ? false : { stream: logDestination },
    // The dashboard polls several routes every few seconds; logging each request filled the
    // autostart log by ~250MB a day. Warnings and errors are still logged.
    disableRequestLogging: true,
    bodyLimit: MAX_HOOK_BODY_SIZE,
  });

  await app.register(fastifyCors, { origin: true });
  await app.register(fastifyWebsocket);

  // Static SPA serving (standalone mode only)
  if (!options.embedded && options.staticDir) {
    await app.register(fastifyStatic, {
      root: options.staticDir,
      prefix: '/',
    });
    // HTML5 history fallback: serve index.html for unmatched routes
    app.setNotFoundHandler((_req, reply) => {
      reply.sendFile('index.html');
    });
  }

  // ── Routes ──────────────────────────────────────────────────

  registerHealthRoute(app);
  registerHookRoute(app, options);
  registerWebSocketRoute(app, options);
  const scene = options.sceneStateFile
    ? new SceneState(options.sceneStateFile)
    : options.embedded
      ? null
      : new SceneState();
  registerDashboardRoutes(app, options, scene);
  registerSceneRoutes(app, options, scene);

  // ── Listen ──────────────────────────────────────────────────

  await app.listen({ host: options.host ?? '127.0.0.1', port: options.port ?? 0 });
  const address = app.server.address();
  const port = typeof address === 'object' ? (address?.port ?? 0) : 0;

  return { app, port };
}

// ── Health ──────────────────────────────────────────────────────

function registerHealthRoute(app: FastifyInstance): void {
  app.get('/api/health', async () => ({
    status: 'ok',
    uptime: Math.floor((Date.now() - startTime) / 1000),
    pid: process.pid,
  }));
}

// ── Hook Events ────────────────────────────────────────────────

function registerHookRoute(app: FastifyInstance, options: HttpServerOptions): void {
  app.post<{
    Params: { providerId: string };
    Body: Record<string, unknown>;
  }>(
    `${HOOK_API_PREFIX}/:providerId`,
    {
      preHandler: bearerAuth(options.token),
      schema: {
        params: {
          type: 'object',
          properties: {
            providerId: { type: 'string', pattern: '^[a-z0-9-]+$' },
          },
          required: ['providerId'],
        },
      },
    },
    async (request, reply) => {
      const { providerId } = request.params;
      const event = request.body;

      if (event.session_id && event.hook_event_name) {
        options.onHookEvent?.(providerId, event);
      }

      reply.send('ok');
    },
  );
}

// ── Dashboard (Bitteul) ─────────────────────────────────────────

const DASHBOARD_MAX_ENTRIES = 300;

/**
 * Read-only conversation access for the scene dashboard. Transcripts hold the user's
 * full conversations, so both routes demand the server token (Bearer), same as hooks.
 */
function registerDashboardRoutes(
  app: FastifyInstance,
  options: HttpServerOptions,
  scene: SceneState | null,
): void {
  const conversations = new ConversationCache(DASHBOARD_MAX_ENTRIES);
  // The agent list is polled every few seconds; a transcript deleted under a live agent
  // logged one warning per poll and grew the autostart log to 400MB.
  const unreadableWarned = new Set<string>();
  const managed = createManagedSessions(app, options);
  const auth = { preHandler: bearerAuth(options.token) };
  const sessionOf = (agent: AgentState): string => path.basename(agent.jsonlFile, '.jsonl');
  const uploads = options.uploadsDir ?? uploadsRoot(os.homedir());
  const templates = new TeamTemplates();
  const titleOf = (sessionId: string): string | null => {
    for (const agent of options.store.values()) {
      if (sessionOf(agent) !== sessionId) continue;
      try {
        return conversations.get(agent.jsonlFile).title;
      } catch {
        return null;
      }
    }
    return null;
  };
  const lastReplyOf = (sessionId: string): string | null => {
    for (const agent of options.store.values()) {
      if (sessionOf(agent) !== sessionId) continue;
      try {
        const entries = conversations.get(agent.jsonlFile).entries;
        for (let i = entries.length - 1; i >= 0; i--) {
          if (entries[i].kind === 'assistant') return entries[i].text;
        }
        return null;
      } catch {
        return null;
      }
    }
    return null;
  };
  registerPushRoutes(app, options, managed, titleOf, lastReplyOf);

  /** Text plus attachments as one user turn; only files this server saved may be attached. */
  const turnContent = (
    text: string,
    attachments: Attachment[] | undefined,
  ): ReturnType<typeof messageContent> | { error: string } => {
    const files = attachments ?? [];
    if (!text.trim() && files.length === 0) return { error: 'empty message' };
    for (const f of files) {
      if (!isInsideUploads(uploads, f.path) || !fs.existsSync(f.path)) {
        return { error: `not an uploaded file: ${f.path}` };
      }
    }
    return messageContent(text, files);
  };

  // Raw file bytes; the name and type ride in the query so a .json file is not parsed as JSON.
  app.register((scope, _opts, done) => {
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES },
      (_request, body, next) => next(null, body),
    );
    scope.post<{ Querystring: { name: string; mime?: string } }>(
      '/api/dashboard/uploads',
      {
        ...auth,
        bodyLimit: MAX_UPLOAD_BYTES,
        schema: {
          querystring: {
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 300 },
              mime: { type: 'string', maxLength: 100 },
            },
          },
        },
      },
      async (request, reply) => {
        if (!Buffer.isBuffer(request.body)) {
          return reply.code(400).send({ error: 'send the file as application/octet-stream' });
        }
        const saved = saveUpload(
          uploads,
          request.query.name,
          request.query.mime || 'application/octet-stream',
          request.body,
        );
        app.log.info({ file: saved.path, size: saved.size }, 'dashboard: file uploaded');
        return saved;
      },
    );
    done();
  });

  app.get('/api/dashboard/agents', auth, async () => {
    let live = new Set<string>();
    let liveKnown = true;
    if (managed) {
      try {
        live = await managed.liveTerminalSessions();
      } catch (err) {
        liveKnown = false;
        app.log.warn({ err }, 'dashboard: could not list live sessions');
      }
    }
    const agents = [];
    for (const agent of options.store.values()) {
      let title: string | null = null;
      let transcriptModel: string | null = null;
      try {
        ({ title, model: transcriptModel } = conversations.get(agent.jsonlFile));
        unreadableWarned.delete(agent.jsonlFile);
      } catch (err) {
        if (!unreadableWarned.has(agent.jsonlFile)) {
          unreadableWarned.add(agent.jsonlFile);
          app.log.warn(
            { err, id: agent.id, file: agent.jsonlFile },
            'dashboard: transcript unreadable',
          );
        }
      }
      const sessionId = sessionOf(agent);
      agents.push({
        id: agent.id,
        sessionId,
        title,
        owner: managed && liveKnown ? managed.owner(sessionId, live) : 'terminal',
        busy: managed?.isBusy(sessionId) ?? false,
        pending: managed?.pendingFor(sessionId) ?? [],
        settings: managed?.settingsFor(sessionId, transcriptModel) ?? null,
        activity: managed?.activity(sessionId) ?? null,
        team: managed?.teamStatus(sessionId) ?? null,
        suggestion: managed?.suggestionFor(sessionId) ?? null,
        // Terminal sessions only show up through their transcript: what tools are running now.
        activeTools: agent.activeToolStatuses ? [...agent.activeToolStatuses.values()] : [],
      });
    }
    return { canReply: !!managed, agents };
  });

  app.get<{ Params: { id: string } }>(
    '/api/dashboard/agents/:id/conversation',
    { ...auth, schema: { params: AGENT_ID_PARAMS } },
    async (request, reply) => {
      const agent = options.store.get(Number(request.params.id));
      if (!agent) return reply.code(404).send({ error: `no agent ${request.params.id}` });
      const view = conversations.get(agent.jsonlFile);
      return {
        id: agent.id,
        title: view.title,
        entries: view.entries.map((e) =>
          e.media ? { ...e, media: describeMedia(e.media) } : { ...e },
        ),
      };
    },
  );

  // Preview bytes for the chat. Only a file this session's transcript mentions is served,
  // so the token cannot be turned into a way to read arbitrary files.
  app.get<{ Params: { id: string }; Querystring: { path: string } }>(
    '/api/dashboard/agents/:id/media',
    {
      ...auth,
      schema: {
        params: AGENT_ID_PARAMS,
        querystring: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string', minLength: 1, maxLength: 4096 } },
        },
      },
    },
    async (request, reply) => {
      const agent = options.store.get(Number(request.params.id));
      if (!agent) return reply.code(404).send({ error: `no agent ${request.params.id}` });
      const wanted = request.query.path;
      const mentioned = conversations
        .get(agent.jsonlFile)
        .entries.some((e) => e.media?.includes(wanted));
      const type = mediaType(wanted);
      if (!mentioned || !type) {
        return reply.code(404).send({ error: `not a media file of this session: ${wanted}` });
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(wanted);
      } catch (err) {
        return reply.code(404).send({ error: `cannot read ${wanted}: ${String(err)}` });
      }
      if (!stat.isFile() || stat.size > MAX_PREVIEW_BYTES) {
        return reply.code(413).send({ error: `too large to preview: ${stat.size} bytes` });
      }
      return reply
        .header('Content-Type', type.mime)
        .header('Content-Length', stat.size)
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .send(fs.createReadStream(wanted));
    },
  );

  app.post<{ Params: { id: string }; Body: { text: string; attachments?: Attachment[] } }>(
    '/api/dashboard/agents/:id/messages',
    { ...auth, schema: { params: AGENT_ID_PARAMS, body: TEXT_BODY } },
    async (request, reply) => {
      const content = turnContent(request.body.text, request.body.attachments);
      if (typeof content === 'object' && 'error' in content) {
        return reply.code(400).send(content);
      }
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      const agent = options.store.get(Number(request.params.id));
      if (!agent) return reply.code(404).send({ error: `no agent ${request.params.id}` });
      return sendOrFail(reply, () =>
        managed.send(sessionOf(agent), content, conversations.get(agent.jsonlFile).model),
      );
    },
  );

  app.post<{
    Body: {
      text: string;
      seat?: number;
      mode?: DashboardMode;
      model?: string | null;
      attachments?: Attachment[];
    };
  }>(
    '/api/dashboard/sessions',
    { ...auth, schema: { body: SESSION_BODY } },
    async (request, reply) => {
      const { text, mode, model, attachments } = request.body;
      const content = turnContent(text, attachments);
      if (typeof content === 'object' && 'error' in content) {
        return reply.code(400).send(content);
      }
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      return sendOrFail(reply, async () => {
        const sessionId = await managed.start(content, {
          ...(mode ? { mode } : {}),
          ...(model !== undefined ? { model } : {}),
        });
        // Hired from an empty desk: that desk becomes the new staff member's seat.
        if (request.body.seat !== undefined) {
          scene?.moveSeats([{ sessionId, seat: request.body.seat }]);
        }
        return { sessionId };
      });
    },
  );

  // A team: the new session is the MD, the text is the brief, and the members join as it delegates.
  // `seats` are the team's desks (MD first); `rooms` are the rooms whose signs take the team name.
  app.post<{
    Body: {
      text: string;
      team: TeamRoster;
      seats?: number[];
      rooms?: number[];
      mode?: DashboardMode;
      attachments?: Attachment[];
    };
  }>(
    '/api/dashboard/teams',
    { ...auth, schema: { body: TEAM_START_BODY } },
    async (request, reply) => {
      const { text, mode, attachments, seats, rooms } = request.body;
      const content = turnContent(text, attachments);
      if (typeof content === 'object' && 'error' in content) {
        return reply.code(400).send(content);
      }
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      const team = request.body.team;
      return sendOrFail(reply, async () => {
        const sessionId = await managed.startTeam(team, content, mode ? { mode } : {});
        if (seats?.length) scene?.moveSeats([{ sessionId, seat: seats[0] }]);
        for (const room of rooms ?? []) scene?.setRoomTitle(room, team.name);
        return { sessionId };
      });
    },
  );

  app.get('/api/dashboard/team-templates', auth, async () => ({
    defaultTeam: DEFAULT_TEAM,
    templates: templates.list(),
  }));

  app.post<{ Body: { team: TeamRoster } }>(
    '/api/dashboard/team-templates',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { team: TEAM_SCHEMA },
          required: ['team'],
        },
      },
    },
    async (request, reply) => {
      const problem = rosterProblem(request.body.team);
      if (problem) return reply.code(400).send({ error: problem });
      templates.save(request.body.team);
      return { ok: true };
    },
  );

  app.delete<{ Params: { name: string } }>(
    '/api/dashboard/team-templates/:name',
    auth,
    async (request, reply) => {
      if (!templates.remove(request.params.name)) {
        return reply.code(404).send({ error: `no template ${request.params.name}` });
      }
      return { ok: true };
    },
  );

  app.post<{ Params: { requestId: string }; Body: { allow: boolean; feedback?: string } }>(
    '/api/dashboard/permissions/:requestId',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          properties: {
            allow: { type: 'boolean' },
            feedback: { type: 'string', maxLength: 4000 },
          },
          required: ['allow'],
        },
      },
    },
    async (request, reply) => {
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      return sendOrFail(reply, () => {
        managed.answer(request.params.requestId, request.body.allow, request.body.feedback);
        return Promise.resolve();
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/dashboard/agents/:id/interrupt',
    { ...auth, schema: { params: AGENT_ID_PARAMS } },
    async (request, reply) => {
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      const agent = options.store.get(Number(request.params.id));
      if (!agent) return reply.code(404).send({ error: `no agent ${request.params.id}` });
      return sendOrFail(reply, () => managed.interrupt(sessionOf(agent)));
    },
  );

  app.post<{ Params: { requestId: string }; Body: { answers: Record<string, string> } }>(
    '/api/dashboard/questions/:requestId',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          required: ['answers'],
          properties: {
            answers: { type: 'object', additionalProperties: { type: 'string' } },
          },
        },
      },
    },
    async (request, reply) => {
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      return sendOrFail(reply, () => {
        managed.answerQuestion(request.params.requestId, request.body.answers);
        return Promise.resolve();
      });
    },
  );

  app.post<{ Params: { id: string }; Body: { mode?: DashboardMode; model?: string | null } }>(
    '/api/dashboard/agents/:id/settings',
    {
      ...auth,
      schema: {
        params: AGENT_ID_PARAMS,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            mode: { type: 'string', enum: [...DASHBOARD_MODES] },
            model: { type: ['string', 'null'], maxLength: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      const agent = options.store.get(Number(request.params.id));
      if (!agent) return reply.code(404).send({ error: `no agent ${request.params.id}` });
      return sendOrFail(reply, () =>
        managed.updateSettings(
          sessionOf(agent),
          request.body,
          conversations.get(agent.jsonlFile).model,
        ),
      );
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/dashboard/agents/:id/catalog',
    { ...auth, schema: { params: AGENT_ID_PARAMS } },
    async (request, reply) => {
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      const agent = options.store.get(Number(request.params.id));
      return sendOrFail(reply, () => managed.catalog(agent ? sessionOf(agent) : ''));
    },
  );

  app.get('/api/dashboard/catalog', auth, async (_request, reply) => {
    if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
    return sendOrFail(reply, () => managed.catalog(''));
  });

  // Take a session from the terminal Claude holding it (idle only), so the phone or another
  // browser can carry on: the next message sent here resumes it under the dashboard.
  app.post<{ Params: { id: string } }>(
    '/api/dashboard/agents/:id/take-over',
    { ...auth, schema: { params: AGENT_ID_PARAMS } },
    async (request, reply) => {
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      const agent = options.store.get(Number(request.params.id));
      if (!agent) return reply.code(404).send({ error: `no agent ${request.params.id}` });
      const sessionId = sessionOf(agent);
      return sendOrFail(reply, async () => {
        await managed.takeOver(sessionId);
        app.log.info(
          { id: agent.id, sessionId },
          'dashboard: session taken over from its terminal',
        );
      });
    },
  );

  // /desk in a terminal: stop that terminal Claude once its current turn ends, so the
  // session carries on from the office (phone, tablet, another browser).
  app.post<{ Body: { sessionId: string; pid: number } }>(
    '/api/dashboard/handoff',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          required: ['sessionId', 'pid'],
          properties: {
            sessionId: { type: 'string', minLength: 1 },
            pid: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      const { sessionId, pid } = request.body;
      return sendOrFail(reply, () => managed.handoffWhenIdle(sessionId, pid));
    },
  );

  // Reopen in a terminal on this PC, for what only an interactive session can do (the
  // claude.ai Artifact tools). A dashboard session is ended first so one process holds it.
  app.post<{ Params: { id: string } }>(
    '/api/dashboard/agents/:id/open-terminal',
    { ...auth, schema: { params: AGENT_ID_PARAMS } },
    async (request, reply) => {
      if (!managed) return reply.code(503).send({ error: 'dashboard sessions unavailable' });
      const agent = options.store.get(Number(request.params.id));
      if (!agent) return reply.code(404).send({ error: `no agent ${request.params.id}` });
      const sessionId = sessionOf(agent);
      if (managed.isBusy(sessionId) || managed.pendingFor(sessionId).length > 0) {
        return reply.code(409).send({ error: 'agent is working or waiting for approval' });
      }
      if ((await managed.liveTerminalSessions()).has(sessionId)) {
        return reply.code(409).send({ error: 'already open in a terminal' });
      }
      const cwd = readSessionCwd(agent.jsonlFile) ?? os.homedir();
      managed.end(sessionId);
      await openSessionInTerminal(sessionId, cwd, managed.claudeExe);
      app.log.info({ id: agent.id, sessionId, cwd }, 'dashboard: session reopened in a terminal');
      return { ok: true };
    },
  );

  // "퇴근": take the agent out of the office. A dashboard session is ended too; a terminal
  // session keeps running in its terminal and only leaves the office. Busy or waiting-for-
  // approval sessions are refused so nobody is sent home mid-task.
  app.post<{ Params: { id: string } }>(
    '/api/dashboard/agents/:id/dismiss',
    { ...auth, schema: { params: AGENT_ID_PARAMS } },
    async (request, reply) => {
      const runtime = options.runtime;
      if (!runtime) return reply.code(503).send({ error: 'agent runtime unavailable' });
      const agent = options.store.get(Number(request.params.id));
      if (!agent) return reply.code(404).send({ error: `no agent ${request.params.id}` });
      const sessionId = sessionOf(agent);
      if (managed?.isBusy(sessionId) || (managed?.pendingFor(sessionId).length ?? 0) > 0) {
        return reply.code(409).send({ error: 'agent is working or waiting for approval' });
      }
      managed?.end(sessionId);
      runtime.dismissalTracker.dismiss(agent.jsonlFile);
      runtime.removeAgent(agent.id);
      app.log.info({ id: agent.id, sessionId }, 'dashboard: agent dismissed');
      return { ok: true };
    },
  );
}

/**
 * Seat arrangement and room signs. Reading is open (the filming view has no token and the
 * data is only seat numbers and room names); changing it needs the server token.
 */
function registerSceneRoutes(
  app: FastifyInstance,
  options: HttpServerOptions,
  scene: SceneState | null,
): void {
  const auth = { preHandler: bearerAuth(options.token) };
  const sessionOf = (agent: AgentState): string => path.basename(agent.jsonlFile, '.jsonl');

  app.get('/api/scene/state', async () => {
    const seats: Record<number, number> = {};
    if (scene) {
      for (const agent of options.store.values()) {
        const seat = scene.seatOf(sessionOf(agent));
        if (seat !== undefined) seats[agent.id] = seat;
      }
    }
    return { seats, rooms: scene?.rooms() ?? {} };
  });

  app.get('/api/dashboard/phone-link', auth, async () => {
    const links = options.phoneLinks ?? [];
    const qr = links.length ? await qrSvg(links[0].url) : null;
    return { links, qr };
  });

  app.post<{ Body: BoardPatch }>(
    '/api/dashboard/profile/board',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { boardText: { type: ['string', 'null'], maxLength: MAX_BOARD_TEXT } },
        },
      },
    },
    async (request, reply) => {
      try {
        return updateDeskBoard(request.body, options.deskProfileFile);
      } catch (err) {
        if (!(err instanceof DeskProfileError)) throw err;
        return reply.code(400).send({ error: err.message });
      }
    },
  );

  app.get('/api/scene/profile', async (_request, reply) => {
    try {
      return readDeskProfile(options.deskProfileFile);
    } catch (err) {
      if (!(err instanceof DeskProfileError)) throw err;
      return reply.code(500).send({ error: err.message });
    }
  });

  app.post<{ Body: { moves: Array<{ agentId: number; seat: number }> } }>(
    '/api/dashboard/seats',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          required: ['moves'],
          properties: {
            moves: {
              type: 'array',
              minItems: 1,
              maxItems: 2,
              items: {
                type: 'object',
                required: ['agentId', 'seat'],
                properties: {
                  agentId: { type: 'integer' },
                  seat: { type: 'integer', minimum: 0, maximum: 999 },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      if (!scene) return reply.code(503).send({ error: 'scene state unavailable' });
      const moves = [];
      for (const { agentId, seat } of request.body.moves) {
        const agent = options.store.get(agentId);
        if (!agent) return reply.code(404).send({ error: `no agent ${agentId}` });
        moves.push({ sessionId: sessionOf(agent), seat });
      }
      scene.moveSeats(moves);
      return { ok: true };
    },
  );

  // The office after empty rooms are pulled together: every seated agent and every room sign.
  app.post<{
    Body: { seats: Array<{ agentId: number; seat: number }>; rooms: Record<string, string> };
  }>(
    '/api/dashboard/arrangement',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          required: ['seats', 'rooms'],
          properties: {
            seats: {
              type: 'array',
              maxItems: 1000,
              items: {
                type: 'object',
                required: ['agentId', 'seat'],
                properties: {
                  agentId: { type: 'integer' },
                  seat: { type: 'integer', minimum: 0, maximum: 999 },
                },
              },
            },
            rooms: {
              type: 'object',
              maxProperties: 1000,
              additionalProperties: { type: 'string', maxLength: MAX_ROOM_TITLE },
            },
          },
        },
      },
    },
    async (request, reply) => {
      if (!scene) return reply.code(503).send({ error: 'scene state unavailable' });
      const seats = [];
      for (const { agentId, seat } of request.body.seats) {
        const agent = options.store.get(agentId);
        if (!agent) return reply.code(404).send({ error: `no agent ${agentId}` });
        seats.push({ sessionId: sessionOf(agent), seat });
      }
      try {
        scene.arrange(seats, request.body.rooms);
      } catch (err) {
        return reply.code(400).send({ error: String(err) });
      }
      app.log.info({ seats: seats.length }, 'dashboard: empty rooms tidied');
      return { ok: true };
    },
  );

  app.post<{ Params: { index: string }; Body: { title: string } }>(
    '/api/dashboard/rooms/:index',
    {
      ...auth,
      schema: {
        params: {
          type: 'object',
          properties: { index: { type: 'string', pattern: '^[0-9]{1,3}$' } },
          required: ['index'],
        },
        body: {
          type: 'object',
          required: ['title'],
          properties: { title: { type: 'string', maxLength: MAX_ROOM_TITLE } },
        },
      },
    },
    async (request, reply) => {
      if (!scene) return reply.code(503).send({ error: 'scene state unavailable' });
      scene.setRoomTitle(Number(request.params.index), request.body.title);
      return { ok: true };
    },
  );
}

const ATTACHMENTS_SCHEMA = {
  type: 'array',
  maxItems: 20,
  items: {
    type: 'object',
    required: ['path', 'name', 'size', 'mime'],
    properties: {
      path: { type: 'string', maxLength: 1000 },
      name: { type: 'string', maxLength: 300 },
      size: { type: 'integer', minimum: 0 },
      mime: { type: 'string', maxLength: 100 },
    },
  },
} as const;

const SESSION_BODY = {
  type: 'object',
  properties: {
    text: { type: 'string', maxLength: 20000 },
    attachments: ATTACHMENTS_SCHEMA,
    seat: { type: 'integer', minimum: 0, maximum: 999 },
    mode: { type: 'string', enum: ['auto', 'default', 'acceptEdits', 'plan'] },
    model: { type: ['string', 'null'], maxLength: 100 },
  },
  required: ['text'],
} as const;

const TEAM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: MAX_TEAM_NAME },
    leadLabel: { type: 'string', minLength: 1, maxLength: 20 },
    leadModel: { type: 'string', enum: TEAM_MODELS },
    cwd: { type: 'string', minLength: 1, maxLength: 1000 },
    budgetUsd: { type: 'number', exclusiveMinimum: 0, maximum: MAX_TEAM_BUDGET_USD },
    members: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_TEAM_MEMBERS,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          key: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,30}$' },
          label: { type: 'string', minLength: 1, maxLength: 20 },
          role: { type: 'string', minLength: 1, maxLength: 500 },
          model: { type: 'string', enum: TEAM_MODELS },
        },
        required: ['key', 'label', 'role', 'model'],
      },
    },
  },
  required: ['name', 'leadLabel', 'leadModel', 'members'],
} as const;

const TEAM_START_BODY = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', maxLength: 20000 },
    attachments: ATTACHMENTS_SCHEMA,
    team: TEAM_SCHEMA,
    seats: {
      type: 'array',
      maxItems: MAX_TEAM_MEMBERS + 1,
      items: { type: 'integer', minimum: 0, maximum: 999 },
    },
    rooms: {
      type: 'array',
      maxItems: MAX_TEAM_MEMBERS + 1,
      items: { type: 'integer', minimum: 0, maximum: 999 },
    },
    mode: { type: 'string', enum: ['auto', 'default', 'acceptEdits', 'plan'] },
  },
  required: ['text', 'team'],
} as const;

const AGENT_ID_PARAMS = {
  type: 'object',
  properties: { id: { type: 'string', pattern: '^-?[0-9]+$' } },
  required: ['id'],
} as const;

const TEXT_BODY = {
  type: 'object',
  properties: {
    text: { type: 'string', maxLength: 20000 },
    attachments: ATTACHMENTS_SCHEMA,
  },
  required: ['text'],
} as const;

async function sendOrFail<T>(reply: FastifyReply, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return (await run()) ?? ({ ok: true } as T);
  } catch (err) {
    const status = err instanceof DashboardSessionError ? err.status : 500;
    reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

/** The end of a reply, where a "shall I go on?" question usually sits. */
function replyTail(reply: string): string {
  const text = reply.trim().replace(/\s+/g, ' ');
  return text.length <= PUSH_DONE_BODY_MAX_CHARS
    ? text
    : `…${text.slice(-(PUSH_DONE_BODY_MAX_CHARS - 1))}`;
}

/** Phone alerts: the page subscribes here, and anything that waits on the user is pushed. */
function registerPushRoutes(
  app: FastifyInstance,
  options: HttpServerOptions,
  managed: ManagedSessions | null,
  titleOf: (sessionId: string) => string | null,
  lastReplyOf: (sessionId: string) => string | null,
): void {
  if (options.embedded) return;
  const auth = { preHandler: bearerAuth(options.token) };
  const push = new PushNotifier((msg, extra) => app.log.info(extra ?? {}, `push: ${msg}`));

  app.get('/api/push/key', auth, async () => ({
    publicKey: push.publicKey,
    subscriptions: push.subscriptionCount,
  }));
  app.post('/api/push/subscribe', auth, async (request, reply) => {
    if (!push.subscribe(request.body)) {
      return reply.code(400).send({ error: 'not a push subscription' });
    }
    return { ok: true };
  });
  app.post<{ Body: { endpoint: string } }>(
    '/api/push/unsubscribe',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          required: ['endpoint'],
          properties: { endpoint: { type: 'string', maxLength: 2000 } },
        },
      },
    },
    async (request) => {
      push.unsubscribe(request.body.endpoint);
      return { ok: true };
    },
  );
  app.post<{ Body: { sessionId: string } }>(
    '/api/push/seen',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          required: ['sessionId'],
          properties: { sessionId: { type: 'string', minLength: 1, maxLength: 200 } },
        },
      },
    },
    async (request) => {
      push.markSeen(request.body.sessionId);
      return { ok: true };
    },
  );

  managed?.onAlert((alert) => {
    if (alert.kind === 'budget') {
      push.notify(
        {
          title: `${alert.member} 예산 소진`,
          body: `$${alert.costUsd.toFixed(2)} / $${alert.budgetUsd.toFixed(2)}에서 팀이 멈췄어요.`,
          sessionId: alert.sessionId,
          tag: `budget:${alert.sessionId}`,
        },
        [alert.sessionId],
      );
      return;
    }
    if (alert.kind === 'done') {
      push.notify(
        {
          title: `${titleOf(alert.sessionId) ?? '직원'} 작업 끝`,
          body: replyTail(alert.reply),
          sessionId: alert.sessionId,
          tag: `done:${alert.sessionId}`,
        },
        [alert.sessionId],
      );
      return;
    }
    const { ask } = alert;
    const name = ask.member ?? titleOf(ask.sessionId) ?? '직원';
    const [title, body] = ask.plan
      ? [`${name} 계획 승인 대기`, ask.plan.summary]
      : ask.questions
        ? [`${name}의 질문`, ask.questions[0].question]
        : ask.chatter !== undefined
          ? [`${name} 확인 필요`, ask.summary]
          : [`${name} 승인 요청`, ask.summary];
    // A member's ask shows in the team chat and in that member's own chat.
    const shownIn = ask.agentId
      ? [ask.sessionId, MEMBER_SESSION_PREFIX + ask.agentId]
      : [ask.sessionId];
    push.notify({ title, body, sessionId: ask.sessionId, tag: `ask:${ask.sessionId}` }, shownIn);
  });

  // PixelAgentsServer.start() passes `store!`, and callers such as tests may omit it.
  if ((options.store as AgentStateStore | undefined) === undefined) return;

  // Terminal sessions: only hook signals count. Without hooks a transcript timer guesses
  // from silence, and any long-running command or pause would buzz the phone.
  options.store.on('broadcast', (message) => {
    if (message.type === 'agentStatus') {
      // The Stop hook ("done"); the later idle reminder (awaitingInput) would repeat it.
      if (message.status !== 'waiting' || message.awaitingInput !== false) return;
      if (typeof message.id !== 'number') return;
      const agent = options.store.get(message.id);
      // Teammates report to their lead; only the lead's finished turn is the user's to read.
      if (!agent?.hookDelivered || agent.leadAgentId !== undefined) return;
      const sessionId = path.basename(agent.jsonlFile, '.jsonl');
      if (managed && managed.owner(sessionId, new Set()) !== 'none') return;
      push.notify(
        {
          title: `${titleOf(sessionId) ?? agent.folderName ?? '직원'} 작업 끝`,
          body: replyTail(lastReplyOf(sessionId) ?? '터미널에서 다음 지시를 기다리고 있어요.'),
          sessionId,
          tag: `done:${sessionId}`,
        },
        [sessionId],
      );
      return;
    }
    if (message.type !== 'agentToolPermission' || typeof message.id !== 'number') return;
    const agent = options.store.get(message.id);
    if (!agent) return;
    const lead = agent.leadAgentId !== undefined ? options.store.get(agent.leadAgentId) : undefined;
    if (!agent.hookDelivered && !lead?.hookDelivered) return;
    const sessionId = path.basename(agent.jsonlFile, '.jsonl');
    // Dashboard sessions already raised their own, more specific alert.
    if (managed && managed.owner(sessionId, new Set()) !== 'none') return;
    push.notify(
      {
        title: `${titleOf(sessionId) ?? agent.folderName ?? '직원'} 승인 대기`,
        body: '터미널에서 승인을 기다리고 있어요.',
        sessionId,
        tag: `ask:${sessionId}`,
      },
      [sessionId],
    );
  });
}

/** Dashboard-owned sessions exist only for the standalone CLI (never inside VS Code). */
function createManagedSessions(
  app: FastifyInstance,
  options: HttpServerOptions,
): ManagedSessions | null {
  if (options.embedded) return null;
  let exe: string;
  try {
    exe = resolveClaudeExecutable();
  } catch (err) {
    app.log.warn({ err }, 'dashboard: replies disabled');
    return null;
  }
  const managed = new ManagedSessions(process.cwd(), exe, (msg, extra) =>
    app.log.info(extra ?? {}, `dashboard: ${msg}`),
  );
  app.addHook('onClose', async () => managed.dispose());
  return managed;
}

// ── WebSocket ──────────────────────────────────────────────────

function registerWebSocketRoute(app: FastifyInstance, options: HttpServerOptions): void {
  app.get('/ws', { websocket: true }, (socket, request) => {
    // CONNECTION gate. Embedded (VS Code) requires the Bearer token. Standalone
    // requires a same-origin handshake instead (isAllowedWebSocketOrigin), so a
    // non-browser local client with no Origin can still watch the office. What
    // may be DONE over an accepted connection is a separate question, decided
    // below.
    if (options.embedded) {
      if (!timingSafeStringEqual(request.headers.authorization ?? '', `Bearer ${options.token}`)) {
        socket.close(WS_CLOSE_UNAUTHORIZED, 'unauthorized');
        return;
      }
    } else if (!isAllowedWebSocketOrigin(request.headers.origin, request.headers.host)) {
      socket.close(WS_CLOSE_FORBIDDEN_ORIGIN, 'forbidden origin');
      return;
    }

    // Both modes prove privilege with the SAME out-of-band secret, differently
    // carried: embedded sends the Bearer token it was handed in-process;
    // standalone sends the `?token=` the CLI printed in the local URL and the
    // SPA forwarded on this handshake. Nothing about a network POSITION is
    // consulted, because every position is reproducible by a forwarder.
    const privileged = options.embedded || standaloneTokenValid(request.url, options.token);

    const { store } = options;

    // Pipe store events to WebSocket client
    const onAgentAdded = (id: number, agent: AgentState) => {
      safeSend(socket, {
        type: 'agentCreated',
        id,
        folderName: agent.folderName,
        isExternal: agent.isExternal || undefined,
        isTeammate: agent.leadAgentId !== undefined || undefined,
        teammateName: agent.agentName,
        parentAgentId: agent.leadAgentId,
        teamName: agent.teamName,
        hooksOnly: agent.hooksOnly || undefined,
        palette: agent.palette,
        hueShift: agent.hueShift,
      });
    };

    const onAgentRemoved = (id: number) => {
      safeSend(socket, { type: 'agentClosed', id });
    };

    const onBroadcast = (message: Record<string, unknown>) => {
      safeSend(socket, message);
    };

    store.on('agentAdded', onAgentAdded);
    store.on('agentRemoved', onAgentRemoved);
    store.on('broadcast', onBroadcast);

    // Handle incoming client messages
    socket.on('message', (data: Buffer | string) => {
      try {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (!options.embedded && msg.type) {
          console.log('[Pixel Agents] WS client message:', msg.type);
        }
        handleClientMessage(msg, (m) => safeSend(socket, m), {
          store,
          runtime: options.runtime,
          cache: options.assetCache ?? null,
          onSetHooksEnabled: options.onSetHooksEnabled,
          onReloadAssets: options.onReloadAssets,
          privileged,
        });
      } catch {
        // Malformed JSON, ignore
      }
    });

    socket.on('close', () => {
      store.off('agentAdded', onAgentAdded);
      store.off('agentRemoved', onAgentRemoved);
      store.off('broadcast', onBroadcast);
    });
  });
}

/**
 * Standalone `/ws` CONNECTION gate: is this handshake same-origin?
 *
 * WebSocket connects are NOT subject to CORS, so without this any web page the
 * user happens to visit could open a socket to 127.0.0.1 and start talking.
 * Comparing Origin's host against the request's own Host header makes the check
 * same-origin by construction — it tracks whatever --host/--port the server was
 * bound to with zero configuration, and treats `localhost` and `127.0.0.1`
 * correctly (a browser derives both headers from the URL that loaded the SPA).
 *
 * A missing Origin still connects: non-browser local clients send none, and the
 * standalone server's read surface is deliberately open to whatever address it
 * was told to bind (`--host 0.0.0.0` exposes the SPA to the LAN by design).
 *
 * This gate is NOT sufficient for privileged actions and never was. Both header
 * values are attacker-supplied, so a DNS-rebound page (`evil.com` → 127.0.0.1)
 * sends `Origin: http://evil.com:PORT` AND `Host: evil.com:PORT` and passes
 * equality. See standaloneTokenValid for what actually guards consent.
 */
export function isAllowedWebSocketOrigin(
  origin: string | undefined,
  host: string | undefined,
): boolean {
  if (origin === undefined || origin === '') return true;
  try {
    return new URL(origin).host === host;
  } catch {
    // An unparseable Origin is not a same-origin browser request.
    return false;
  }
}

/**
 * Whether this socket may send PRIVILEGED messages — the ones that reach
 * outside `~/.pixel-agents/`. Today that is `setHooksEnabled`, which grants
 * durable, machine-wide consent to modify `~/.claude/settings.json` and
 * installs (or removes) a 12-event hook set.
 *
 * The handshake must carry the server token in its `?token=` query. That token
 * is minted at startup (server.ts), printed by the CLI inside the LOCAL url it
 * emits to the operator's terminal, and forwarded by the SPA loaded from that
 * url (webview-ui/src/transport/index.ts). It is the Jupyter model.
 *
 * Why a secret rather than a network position: EVERY position is reproducible.
 * The predecessor of this function required a loopback peer address AND a
 * loopback `Host`, on the theory that only a real local browser satisfies both.
 * A dumb TCP forwarder bound to the LAN, piping bytes verbatim to 127.0.0.1,
 * presents the server exactly what the SPA presents — `remoteAddress` is
 * 127.0.0.1 because the forwarder terminated the hop there, and `Host` is
 * whatever the remote client typed. Reproduced against the real `dist/cli.js`:
 * a client on another machine acquired consent and a 12-event install. Peer
 * address and Host/Origin are all carried BY the channel a proxy speaks, so the
 * gate must ride something the channel never carries — an out-of-band secret
 * the operator's own URL delivers and the forwarded attacker never sees.
 *
 * A tokenless client is not locked out of Pixel Agents — it connects and
 * watches the office exactly as before (the connection gate,
 * isAllowedWebSocketOrigin, is separate and unchanged). It simply cannot
 * approve a change to a file in someone's home directory.
 */
function standaloneTokenValid(url: string | undefined, expected: string): boolean {
  // Defensive: an empty configured token would otherwise privilege every
  // handshake that omits the query (both sides compare equal as '').
  if (!expected) return false;
  let provided: string;
  try {
    // Parsed against a dummy base because `request.url` is path-relative. Read
    // from the raw url rather than a framework-parsed query so the gate does
    // not depend on @fastify/websocket populating one on the upgrade request.
    provided = new URL(url ?? '', 'http://localhost').searchParams.get('token') ?? '';
  } catch {
    return false;
  }
  return timingSafeStringEqual(provided, expected);
}

// ── Auth Helper ────────────────────────────────────────────────

/** Constant-time string compare, length-guarded (timingSafeEqual throws on a
 *  length mismatch). One implementation for all three token comparisons. */
function timingSafeStringEqual(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual);
  const expectedBuf = Buffer.from(expected);
  return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function bearerAuth(expectedToken: string) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!timingSafeStringEqual(request.headers.authorization ?? '', `Bearer ${expectedToken}`)) {
      reply.code(401).send('unauthorized');
    }
  };
}

// ── Utilities ──────────────────────────────────────────────────

function safeSend(
  socket: { send: (data: string) => void; readyState: number },
  message: Record<string, unknown>,
): void {
  // WebSocket.OPEN = 1
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(message));
  }
}
