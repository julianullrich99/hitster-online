import { config as loadEnv } from 'dotenv';
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import { existsSync } from 'fs';
import { randomUUID } from 'crypto';
import { join, resolve } from 'path';

// Load server/.env even when started from repo root (e.g. npx tsx server/src/index.ts)
for (const envPath of [
  resolve(__dirname, '..', '.env'),
  resolve(__dirname, '..', '..', '..', '.env'),
  resolve(process.cwd(), 'server', '.env'),
  resolve(process.cwd(), '.env'),
]) {
  if (existsSync(envPath)) {
    loadEnv({ path: envPath });
    break;
  }
}
import {
  CARDS_TO_WIN_DEFAULT,
  CARDS_TO_WIN_MIN,
  CHALLENGE_WINDOW_MS as DEFAULT_CHALLENGE_WINDOW_MS,
  FLIP_REVEAL_DISPLAY_MS as DEFAULT_FLIP_REVEAL_DISPLAY_MS,
  TURN_SECONDS_DEFAULT,
  TURN_SECONDS_OPTIONS,
} from '../../shared/constants';
import type { Socket } from 'socket.io';
import type {
  ServerToClientEvents,
  ClientToServerEvents,
  SocketAuth,
  RoundConfig,
  Challenge,
  Room,
  Card,
  CardHidden,
  Lang,
} from '../../shared/types';
import { createSpotifyClient } from './spotify/client';
import { OriginalYears, createOriginalYears } from './spotify/originalYears';
import { songKey } from './spotify/labels';
import {
  fetchEmbedPreviewUrl,
  isSpotifyTrackPageUrl,
  isValidSpotifyTrackId,
} from './spotify/embedPreview';
import { SpotifyConnect, SpotifyConnectError, type SavedLogin } from './spotify/connect';
import { connectResultHtml, parseLang, type ConnectPageMessage } from './spotify/connectPage';
import { RoomStore } from './rooms/store';
import { HANDOFF_VERSION, takeHandoff, writeHandoff, type Handoff, type RoomRuntime } from './rooms/handoff';
import * as engine from './game/engine';
import * as gameLog from './game/gameLog';
import * as naming from './game/naming';

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const app = express();
const httpServer = createServer(app);

const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
  cors: {
    origin: process.env.CLIENT_URL || 'http://localhost:5173',
    methods: ['GET', 'POST'],
  },
});

app.use(cors());
app.use(express.json());

const store = new RoomStore();
const spotify = createSpotifyClient();
// Original release years (MusicBrainz) — Spotify dates songs by re-releases and compilations
const originalYears = createOriginalYears();
/** Round start waits at most this long for the starting cards' original years */
const STARTING_YEARS_DEADLINE_MS = 8000;
// roomCode → round number whose deck years are being corrected (one loop per room)
const yearCorrections = new Map<string, number>();

// ── Logging ─────────────────────────────────────────────────────────────────
// One line per game/audio event, "[ROOM] area: message" — grep a room code to follow a game.

function rlog(roomCode: string, area: string, msg: string): void {
  console.log(`[${roomCode}] ${area}: ${msg}`);
}

function rwarn(roomCode: string, area: string, msg: string): void {
  console.warn(`[${roomCode}] ${area}: ⚠ ${msg}`);
}

/** Player or team name for logs */
function nameOf(roomCode: string, id: string | undefined): string {
  if (!id) return '?';
  const room = store.get(roomCode);
  return room?.players[id]?.displayName ?? room?.teams?.[id]?.name ?? id.slice(0, 8);
}

/** "Title" – Artist (year, trackId) */
function songOf(card: Pick<Card, 'title' | 'artist' | 'releaseYear' | 'trackId'>): string {
  return `"${card.title}" – ${card.artist} (${card.releaseYear}, ${card.trackId})`;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
const spotifyConnect = new SpotifyConnect(
  process.env.SPOTIFY_CLIENT_ID ?? '',
  process.env.SPOTIFY_CLIENT_SECRET ?? '',
);

// In TEST_MODE the challenge window is much shorter to keep tests fast
const CHALLENGE_WINDOW_MS =
  process.env.TEST_MODE === 'true' ? 500 : DEFAULT_CHALLENGE_WINDOW_MS;
const FLIP_REVEAL_DISPLAY_MS =
  process.env.TEST_MODE === 'true' ? 300 : DEFAULT_FLIP_REVEAL_DISPLAY_MS;

// socketId → { sessionId, roomCode }
const socketSession = new Map<string, { sessionId: string; roomCode: string }>();
// socketId → roomCode for observer screens (TV); they are not players
const observerSockets = new Map<string, string>();

function setObserverCount(roomCode: string): void {
  const room = store.get(roomCode);
  if (!room) return;
  const observers = [...observerSockets.values()].filter(c => c === roomCode).length;
  if ((room.observers ?? 0) === observers) return;
  const updated = { ...room, observers };
  store.set(updated);
  io.to(roomCode).emit('room:updated', updated);
}

// roomCode → Spotify device id of the TV screen's in-browser player (a TV reload makes a new one)
const tvDevices = new Map<string, string>();

// roomCode → remaining deck
const liveDecks = new Map<string, ReturnType<typeof engine.drawCard>['remaining']>();

// roomCode → card drawn this turn (not yet flipped)
const pendingCards = new Map<string, ReturnType<typeof engine.drawCard>['card']>();

// roomCode → per-turn challenge list (separate from room state to avoid type pollution)
const pendingChallenges = new Map<string, Challenge[]>();

// roomCode → challenge window timer
const challengeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const flipAdvanceTimers = new Map<string, ReturnType<typeof setTimeout>>();

// roomCode → pending empty-room deletion timer
const pendingDeletes = new Map<string, ReturnType<typeof setTimeout>>();
const EMPTY_ROOM_TTL_MS = process.env.TEST_MODE === 'true' ? 5_000 : 60_000;

// Disconnect: auto-skip after this delay if still in place phase
const TURN_TIMEOUT_MS = process.env.TEST_MODE === 'true' ? 3_000 : 15_000;

// Connected player: max time to place before auto-skip (full turn clock), from the round config.
// Fixed in TEST_MODE so Playwright can complete place flows before auto-skip.
function placeTimeoutMs(room: Room): number | null {
  if (process.env.TEST_MODE === 'true') return 25_000;
  const seconds = room.activeRound?.config.turnSeconds;
  return seconds ? seconds * 1000 : null;
}

// roomCode → place-phase turn timer (listen + place)
const placeTurnTimers = new Map<string, ReturnType<typeof setTimeout>>();

// roomCode → Spotify device playing the current turn's full song (absent = previews this turn)
const turnSpeakers = new Map<string, { deviceName: string }>();

// roomCode → bumped whenever the room's Spotify playback is started or stopped, so a slow
// play request or playback check can tell that something newer superseded it
const speakerSeq = new Map<string, number>();

// roomCode → when the current turn's placing time runs out (null = no limit)
const turnDeadlines = new Map<string, number | null>();

/** Check this long after play that the song really plays, and once more before giving up */
const SPEAKER_CHECK_DELAYS_MS = [1500, 1500];

/** A song that won't start on the device is swapped for a new card at most this often per turn */
const MAX_SONG_REPLACEMENTS = 2;
// roomCode → songs replaced in the current turn
const songReplacements = new Map<string, number>();
// rooms whose next startTurn replaces the current turn's song (same player, new card)
const replacingSong = new Set<string>();

// playerId → pending disconnect-skip timer (so it can be cancelled on reconnect)
const disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

// roomCode → player/team whose turn is due but was offline when it came up (no card drawn yet).
// Their return starts the turn; without this a quick rejoin cancelled the skip and the round hung.
const waitingTurns = new Map<string, string>();

// ---------------------------------------------------------------------------
// HTTP routes — API endpoints must be registered before the SPA catch-all
// ---------------------------------------------------------------------------

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', rooms: store.getAll().length });
});

app.get('/rooms', (_req, res) => {
  res.json(store.getSummaries());
});

app.get('/api/spotify/tracks/:trackId/embed-preview', async (req, res) => {
  const { trackId } = req.params;
  if (!isValidSpotifyTrackId(trackId)) {
    res.status(400).json({ error: 'Invalid Spotify track ID' });
    return;
  }
  try {
    const streamUrl = await fetchEmbedPreviewUrl(trackId);
    res.json({ streamUrl } satisfies { streamUrl: string | null });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to resolve embed preview';
    res.status(502).json({ error: message });
  }
});

// ── Spotify Connect (full songs on one device) ────────────────────────────────
// Any player can link a Premium account; tokens stay on the server (spotify/connect.ts).
// The browser keeps a sealed copy of the login so the next room needs no Spotify login.

function spotifyRedirectUri(req: express.Request): string {
  if (process.env.SPOTIFY_REDIRECT_URI) return process.env.SPOTIFY_REDIRECT_URI;
  const proto = (req.get('x-forwarded-proto') ?? req.protocol).split(',')[0].trim();
  return `${proto}://${req.get('host')}/api/spotify/connect/callback`;
}

function connectResultPage(
  res: express.Response,
  status: number,
  lang: Lang,
  message: ConnectPageMessage,
  params?: { name?: string; saved?: SavedLogin },
): void {
  res.status(status).type('html').send(connectResultHtml(lang, message, params));
}

app.get('/api/spotify/connect/login', (req, res) => {
  const roomCode = String(req.query.room ?? '').toUpperCase();
  const sessionId = String(req.query.session ?? '');
  const lang = parseLang(req.query.lang);
  const room = store.get(roomCode);
  if (!spotifyConnect.configured || process.env.TEST_MODE === 'true') {
    connectResultPage(res, 503, lang, 'not_configured');
    return;
  }
  if (!room || !engine.canLinkSpotify(room, sessionId)) {
    connectResultPage(res, 403, lang, 'owner_only');
    return;
  }
  res.redirect(spotifyConnect.beginLogin(roomCode, sessionId, spotifyRedirectUri(req), lang));
});

app.get('/api/spotify/connect/callback', async (req, res) => {
  const login = spotifyConnect.takeLogin(String(req.query.state ?? ''));
  if (!login) {
    // Unknown or expired state — the language went with it, so use the default
    connectResultPage(res, 400, parseLang(undefined), 'expired');
    return;
  }
  const { lang } = login;
  if (req.query.error || !req.query.code) {
    connectResultPage(res, 400, lang, 'cancelled');
    return;
  }
  try {
    const saved = await spotifyConnect.completeLogin(login, String(req.query.code));
    const room = store.get(login.roomCode);
    if (!room) {
      spotifyConnect.unlink(login.roomCode);
      connectResultPage(res, 404, lang, 'room_gone', { saved });
      return;
    }
    const updated = engine.setSpotifyAccount(room, saved.accountName, login.sessionId);
    store.set(updated);
    rlog(room.code, 'audio', `${nameOf(room.code, login.sessionId)} linked Spotify ${saved.accountName} (login)`);
    io.to(room.code).emit('room:updated', updated);
    connectResultPage(res, 200, lang, 'connected', { name: saved.accountName, saved });
  } catch (err) {
    console.warn('[Spotify Connect] login failed:', err instanceof Error ? err.message : err);
    const code = err instanceof SpotifyConnectError ? err.code : 'other';
    connectResultPage(res, 400, lang, code === 'not_premium' || code === 'not_allowed' ? code : 'failed');
  }
});

// Serve built React client if available, otherwise redirect to Vite dev server
function resolveClientDist(): string | null {
  const candidates = [
    join(__dirname, '../../client/dist'), // tsx dev (server/src)
    join(__dirname, '../../../../client/dist'), // compiled (server/dist/server/src)
    join(process.cwd(), 'client/dist'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir;
  }
  return null;
}

const clientDist = resolveClientDist();
if (clientDist) {
  app.use(express.static(clientDist));
  app.get('*', (_req, res) => res.sendFile(join(clientDist, 'index.html')));
} else {
  const devUrl = process.env.CLIENT_URL || 'http://localhost:5173';
  app.get('/', (_req, res) => res.redirect(devUrl));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clearChallengeTimer(roomCode: string): void {
  const t = challengeTimers.get(roomCode);
  if (t !== undefined) { clearTimeout(t); challengeTimers.delete(roomCode); }
}

function clearFlipAdvanceTimer(roomCode: string): void {
  const t = flipAdvanceTimers.get(roomCode);
  if (t !== undefined) { clearTimeout(t); flipAdvanceTimers.delete(roomCode); }
}

function clearPlaceTurnTimer(roomCode: string): void {
  const t = placeTurnTimers.get(roomCode);
  if (t !== undefined) { clearTimeout(t); placeTurnTimers.delete(roomCode); }
}

function purgeRoomRuntime(roomCode: string): void {
  const room = store.get(roomCode);
  if (room) pauseSpeaker(room, 'room closed');
  spotifyConnect.unlink(roomCode);
  turnSpeakers.delete(roomCode);
  speakerSeq.delete(roomCode);
  turnDeadlines.delete(roomCode);
  songReplacements.delete(roomCode);
  replacingSong.delete(roomCode);
  yearCorrections.delete(roomCode);
  tvDevices.delete(roomCode);
  clearPlaceTurnTimer(roomCode);
  clearChallengeTimer(roomCode);
  clearFlipAdvanceTimer(roomCode);
  pendingCards.delete(roomCode);
  pendingChallenges.delete(roomCode);
  liveDecks.delete(roomCode);
  waitingTurns.delete(roomCode);
  const pendingDelete = pendingDeletes.get(roomCode);
  if (pendingDelete !== undefined) {
    clearTimeout(pendingDelete);
    pendingDeletes.delete(roomCode);
  }
}

function scheduleEmptyRoomDeletion(roomCode: string): void {
  const existing = pendingDeletes.get(roomCode);
  if (existing !== undefined) clearTimeout(existing);

  const t = setTimeout(() => {
    pendingDeletes.delete(roomCode);
    const cur = store.get(roomCode);
    if (!cur || !engine.allParticipantsOffline(cur)) return;
    purgeRoomRuntime(roomCode);
    store.delete(roomCode);
    console.log(`[room] deleted ${roomCode} (all participants offline)`);
  }, EMPTY_ROOM_TTL_MS);
  pendingDeletes.set(roomCode, t);
}

function autoSkipActiveTurn(
  roomCode: string,
  playerId: string,
  reason: 'disconnect' | 'timeout',
): void {
  clearPlaceTurnTimer(roomCode);
  clearChallengeTimer(roomCode);
  const card = pendingCards.get(roomCode);

  const cur = store.get(roomCode);
  if (!cur?.activeRound) return;
  if (cur.activeRound.turnOrder[cur.activeRound.turnIndex] !== playerId) return;
  // Either mid-turn (card drawn, place phase) or a turn that never started because they were offline
  const waiting = waitingTurns.get(roomCode) === playerId;
  if (!waiting && cur.activeRound.currentTurn?.phase !== 'place') return;
  waitingTurns.delete(roomCode);
  pendingCards.delete(roomCode);
  pendingChallenges.delete(roomCode);

  rlog(roomCode, 'turn', `${nameOf(roomCode, playerId)} skipped (${reason === 'timeout' ? 'time up' : 'offline'})${card ? `, card was ${songOf(card)}` : ''}`);
  // Only turns missed while offline count towards removal — a slow player keeps their seat
  const logged = gameLog.logAutoSkip(cur, playerId, reason);
  const withMissed = reason === 'disconnect' ? engine.incrementMissedTurns(logged, playerId) : logged;
  const missed = withMissed.players[playerId]?.missedTurns ?? 0;

  io.to(roomCode).emit('turn:auto-skipped', { playerId, reason });

  const advance = (latest: Room) => {
    const next = reason === 'disconnect' && missed >= 2
      ? engine.removeFromTurnOrder(latest, playerId)
      : engine.advanceTurn(latest);
    store.set(next);
    io.to(roomCode).emit('room:updated', next);
    void startTurn(roomCode);
  };

  const turn = withMissed.activeRound?.currentTurn;
  if (!card || !turn || !withMissed.activeRound) { advance(withMissed); return; }

  // A drawn card is shown for the usual reveal time (marked wrong, at the spot it belonged)
  const ar = withMissed.activeRound;
  const entityId = engine.activeEntityId(withMissed, turn.activeId);
  const timeline = ar.timelines[entityId] ?? { ownerId: entityId, cards: [] };
  const position = timeline.cards.filter(c => c.releaseYear <= card.releaseYear).length;
  const revealed = gameLog.logFlip(
    { ...withMissed, activeRound: { ...ar, currentTurn: { ...turn, phase: 'flip' } } },
    card.title,
    false,
  );
  store.set(revealed);
  io.to(roomCode).emit('turn:flipped', {
    card,
    correct: false,
    activePlayerId: turn.activeId,
    placedPosition: position,
    updatedTimeline: timeline,
    timelines: ar.timelines,
    tokensUpdated: ar.tokens,
    challengeResults: [],
    timedOut: true,
  });
  io.to(roomCode).emit('room:updated', revealed);

  clearFlipAdvanceTimer(roomCode);
  const timer = setTimeout(() => {
    flipAdvanceTimers.delete(roomCode);
    const latest = store.get(roomCode);
    if (!latest?.activeRound || latest.status !== 'round_active') return;
    advance(latest);
  }, FLIP_REVEAL_DISPLAY_MS);
  flipAdvanceTimers.set(roomCode, timer);
}

function schedulePlaceTurnTimeout(roomCode: string, playerId: string, timeoutMs: number | null): void {
  clearPlaceTurnTimer(roomCode);
  if (timeoutMs === null) return;
  const timer = setTimeout(() => {
    placeTurnTimers.delete(roomCode);
    autoSkipActiveTurn(roomCode, playerId, 'timeout');
  }, timeoutMs);
  placeTurnTimers.set(roomCode, timer);
}

function scheduleDisconnectSkip(roomCode: string, playerId: string, delayMs = TURN_TIMEOUT_MS): void {
  const existing = disconnectTimers.get(playerId);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    disconnectTimers.delete(playerId);
    autoSkipActiveTurn(roomCode, playerId, 'disconnect');
  }, delayMs);

  disconnectTimers.set(playerId, timer);
}

async function resolveTurnStreamUrl(card: {
  trackId: string;
  previewUrl: string;
  streamUrl?: string | null;
}): Promise<string | null> {
  if (card.streamUrl) return card.streamUrl;
  if (!isSpotifyTrackPageUrl(card.previewUrl)) return card.previewUrl;
  if (process.env.TEST_MODE === 'true') return null;
  try {
    return await fetchEmbedPreviewUrl(card.trackId);
  } catch (err) {
    console.warn(`[Spotify] embed preview failed for ${card.trackId}: ${errText(err)}`);
    return null;
  }
}

function bumpSpeakerSeq(roomCode: string): number {
  const seq = (speakerSeq.get(roomCode) ?? 0) + 1;
  speakerSeq.set(roomCode, seq);
  return seq;
}

/** Stop the full song on the room's Spotify device, if one is playing. */
function pauseSpeaker(room: Room, reason = 'stop'): void {
  bumpSpeakerSeq(room.code);
  turnSpeakers.delete(room.code);
  const deviceId = room.audio.spotify?.deviceId;
  if (deviceId) {
    rlog(room.code, 'spotify', `pause on ${room.audio.spotify?.deviceName ?? deviceId} (${reason})`);
    void spotifyConnect.pause(room.code, deviceId);
  }
}

/** Same song as the card: title (without version suffixes) and one of the artists match. */
function isSameSong(title: string, artists: string[], card: Card): boolean {
  const cardArtists = card.artist.split(',').map(a => a.trim());
  return artists.some(a => cardArtists.some(c => songKey(title, a) === songKey(card.title, c)));
}

function logSpotifyFallback(roomCode: string, deviceName: string): void {
  const latest = store.get(roomCode);
  if (!latest) return;
  const withLog = gameLog.logSpotifyFallback(latest, deviceName);
  store.set(withLog);
  io.to(roomCode).emit('room:updated', withLog);
}

/**
 * Start the turn's full song on the room's Spotify device. Returns the device for the
 * turn:started payload, or null when the turn should use previews (mode off, Spotify failed,
 * or a newer start/stop superseded this one while it waited for Spotify).
 */
async function playOnSpeaker(roomCode: string, card: Card): Promise<{ deviceName: string } | null> {
  const seq = bumpSpeakerSeq(roomCode);
  turnSpeakers.delete(roomCode);
  const room = store.get(roomCode);
  const speaker = room ? engine.spotifySpeaker(room) : null;
  if (!room || !speaker) {
    if (room?.audio.mode === 'spotify') rwarn(roomCode, 'spotify', 'full songs on, but no device picked — previews');
    return null;
  }
  const started = Date.now();
  rlog(roomCode, 'spotify', `play ${songOf(card)} on ${speaker.deviceName} …`);
  try {
    await spotifyConnect.play(roomCode, speaker.deviceId, card.trackId);
    rlog(roomCode, 'spotify', `play accepted after ${Date.now() - started}ms`);
  } catch (err) {
    rwarn(roomCode, 'spotify', `play FAILED after ${Date.now() - started}ms on ${speaker.deviceName}: ${errText(err)} — previews this turn`);
    if (speakerSeq.get(roomCode) === seq) {
      logSpotifyFallback(roomCode, speaker.deviceName);
      // Don't let the previous song keep playing next to the previews
      void spotifyConnect.pause(roomCode);
    }
    return null;
  }
  if (speakerSeq.get(roomCode) !== seq) {
    rlog(roomCode, 'spotify', 'play superseded by a newer audio change');
    return null;
  }
  const result = { deviceName: speaker.deviceName };
  turnSpeakers.set(roomCode, result);
  void verifySpeaker(roomCode, card, speaker.deviceName, seq);
  return result;
}

/**
 * Spotify can accept a play request and still play nothing (song not available in the
 * account's country, device asleep, autoplay blocked on the TV). Then the turn would stay
 * silent on every device. Check what the account really plays; if it isn't the turn's song,
 * switch this turn to previews. When the check itself fails we leave it alone.
 */
async function verifySpeaker(roomCode: string, card: Card, deviceName: string, seq: number): Promise<void> {
  if (process.env.TEST_MODE === 'true') return;
  const superseded = () => speakerSeq.get(roomCode) !== seq || pendingCards.get(roomCode) !== card;
  let seen = 'nothing';
  let songLoaded = false;
  for (const [i, delay] of SPEAKER_CHECK_DELAYS_MS.entries()) {
    await new Promise(r => setTimeout(r, delay));
    if (superseded()) return;
    let now: Awaited<ReturnType<typeof spotifyConnect.nowPlaying>>;
    try {
      now = await spotifyConnect.nowPlaying(roomCode);
    } catch (err) {
      rwarn(roomCode, 'spotify', `check ${i + 1}: could not read playback (${errText(err)}) — leaving it`);
      return;
    }
    if (superseded()) return;
    // The same song often has several ids (single, album, re-release) and Spotify may report
    // another one than we asked for — compare by title and artist too
    const isTurnSong =
      now.trackId === card.trackId ||
      now.linkedFromId === card.trackId ||
      (now.title !== null && isSameSong(now.title, now.artists, card));
    const reported = now.trackId
      ? `"${now.title}" – ${now.artists.join(', ')} (${now.trackId}${now.linkedFromId ? `, from ${now.linkedFromId}` : ''})`
      : 'no track';
    const verdict = isTurnSong && now.isPlaying ? 'OK' : isTurnSong ? 'right song, NOT playing' : 'OTHER song';
    rlog(
      roomCode,
      'spotify',
      `check ${i + 1}/${SPEAKER_CHECK_DELAYS_MS.length}: device ${now.deviceId ?? '?'} reports ${reported} ${now.isPlaying ? 'playing' : 'paused'} → ${verdict}`,
    );
    if (isTurnSong && now.isPlaying) return;
    songLoaded = isTurnSong;
    seen = `${reported}${now.isPlaying ? ' playing' : ' paused'}`;
  }
  // Another track or none: this song can't play (e.g. not available in the country) — draw
  // a new one. The song loaded but paused: the device is the problem — a new song won't help.
  if (!songLoaded && replaceSong(roomCode)) {
    rwarn(roomCode, 'spotify', `${songOf(card)} did not play on ${deviceName} (Spotify reports ${seen}) — drawing a new song`);
    const latest = store.get(roomCode);
    if (latest) {
      const withLog = gameLog.logSpotifySongReplaced(latest, deviceName);
      store.set(withLog);
      io.to(roomCode).emit('room:updated', withLog);
    }
    return;
  }
  rwarn(roomCode, 'spotify', `${songOf(card)} did not play on ${deviceName} (Spotify reports ${seen}) — previews this turn`);
  const room = store.get(roomCode);
  if (!room) return;
  logSpotifyFallback(roomCode, deviceName);
  pauseSpeaker(room, 'song did not play');
  void broadcastTurnAudio(roomCode);
}

/**
 * Discard the turn's card (nobody has seen it) and start the same player's turn again with
 * the next card. Only before the card is placed, at most MAX_SONG_REPLACEMENTS times per turn,
 * and while the deck has cards. Returns false when it didn't.
 */
function replaceSong(roomCode: string): boolean {
  const room = store.get(roomCode);
  const turn = room?.activeRound?.currentTurn;
  if (!room || room.status !== 'round_active' || turn?.phase !== 'place') return false;
  if ((songReplacements.get(roomCode) ?? 0) >= MAX_SONG_REPLACEMENTS) {
    rlog(roomCode, 'spotify', `already replaced ${MAX_SONG_REPLACEMENTS} songs this turn — no new song`);
    return false;
  }
  if ((liveDecks.get(roomCode)?.length ?? 0) === 0) return false;
  clearPlaceTurnTimer(roomCode);
  pendingCards.delete(roomCode);
  replacingSong.add(roomCode);
  void startTurn(roomCode);
  return true;
}

type TurnStartedPayload = Parameters<ServerToClientEvents['turn:started']>[0];

function buildTurnStartedPayload(
  room: Room,
  activeId: string,
  hidden: CardHidden,
  streamUrl: string | null,
  turnEndsAt: number | null,
  playAt: number,
  speaker: { deviceName: string } | null,
): TurnStartedPayload {
  return {
    activePlayerId: activeId,
    card: hidden,
    previewUrl: hidden.previewUrl,
    streamUrl,
    playAt,
    serverNow: Date.now(),
    timelineLength: engine.timelineLength(room, activeId),
    turnEndsAt,
    speaker,
  };
}

function turnEndsAtFor(room: Room): number | null {
  const ms = placeTimeoutMs(room);
  return ms === null ? null : Date.now() + ms;
}

/** Catch up joiners / reconnects who missed the room-wide turn:started broadcast. */
async function emitTurnSnapshot(
  socket: Socket<ClientToServerEvents, ServerToClientEvents>,
  room: Room,
): Promise<void> {
  const ar = room.activeRound;
  if (room.status !== 'round_active' || !ar?.currentCard || !ar.currentTurn) return;

  if (!pendingCards.get(room.code)) return;

  const activeId = ar.currentTurn.activeId;
  const speaker = turnSpeakers.get(room.code) ?? null;
  const streamUrl = speaker ? null : await resolveTurnStreamUrl(ar.currentCard);
  const inPlacePhase = ar.currentTurn.phase === 'place';

  socket.emit(
    'turn:started',
    buildTurnStartedPayload(
      room,
      activeId,
      ar.currentCard,
      streamUrl,
      turnDeadlines.has(room.code) ? turnDeadlines.get(room.code)! : turnEndsAtFor(room),
      inPlacePhase && !speaker ? Date.now() + 600 : 0,
      speaker,
    ),
  );
}

/**
 * The turn's audio changed mid-turn (owner switched mode or device, Spotify failed):
 * send the current turn again to the whole room with the new audio. Previews restart
 * from the beginning in sync; the Spotify song starts from the beginning on the device.
 */
async function broadcastTurnAudio(roomCode: string): Promise<void> {
  const room = store.get(roomCode);
  const ar = room?.activeRound;
  const card = pendingCards.get(roomCode);
  if (!room || room.status !== 'round_active' || !ar?.currentCard || !ar.currentTurn || !card) return;
  if (ar.currentTurn.phase === 'flip') return;

  const speaker = turnSpeakers.get(roomCode) ?? null;
  const streamUrl = speaker ? null : await resolveTurnStreamUrl(card);
  // Still the same turn after resolving the preview?
  const latest = store.get(roomCode);
  if (pendingCards.get(roomCode) !== card || !latest?.activeRound?.currentTurn) return;
  if (latest.activeRound.currentTurn.phase === 'flip') return;
  if ((turnSpeakers.get(roomCode) ?? null) !== speaker) return; // changed again meanwhile; that call re-sends

  rlog(
    roomCode,
    'audio',
    `re-sent the turn to everyone: ${speaker ? `full song on ${speaker.deviceName}` : `preview ${streamUrl ? 'mp3' : 'UNAVAILABLE (no mp3)'}`}`,
  );
  io.to(roomCode).emit(
    'turn:started',
    buildTurnStartedPayload(
      latest,
      latest.activeRound.currentTurn.activeId,
      { ...latest.activeRound.currentCard!, streamUrl },
      streamUrl,
      turnDeadlines.has(roomCode) ? turnDeadlines.get(roomCode)! : turnEndsAtFor(latest),
      speaker ? 0 : Date.now() + 600,
      speaker,
    ),
  );
}

/**
 * Apply an audio change (mode, device) to the turn that is playing right now.
 * `before`: the turn's speaker before the change (the caller may already have paused it).
 */
async function retuneTurnAudio(
  roomCode: string,
  before: { deviceName: string } | null = turnSpeakers.get(roomCode) ?? null,
): Promise<void> {
  const room = store.get(roomCode);
  const card = pendingCards.get(roomCode);
  const phase = room?.activeRound?.currentTurn?.phase;
  if (!room || room.status !== 'round_active' || !card || !phase || phase === 'flip') return;
  if (engine.spotifySpeaker(room)) {
    const seq = (speakerSeq.get(roomCode) ?? 0) + 1; // the one playOnSpeaker takes
    await playOnSpeaker(roomCode, card);
    if (speakerSeq.get(roomCode) !== seq) return; // a newer change re-sends the turn
  } else if (turnSpeakers.has(roomCode)) {
    pauseSpeaker(room);
  }
  const after = turnSpeakers.get(roomCode) ?? null;
  if (before === null && after === null) return; // previews before and after: let them play on
  await broadcastTurnAudio(roomCode);
}

function logYearCorrection(roomCode: string, card: Card, year: number): void {
  rlog(roomCode, 'years', `"${card.title}" – ${card.artist}: ${card.releaseYear} → ${year} (MusicBrainz)`);
}

/** Starting cards are face up right away: fix their years before dealing (with a deadline). */
async function correctStartingCards(roomCode: string, cards: Card[], count: number): Promise<Card[]> {
  const head = cards.slice(0, count);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>(r => { timer = setTimeout(r, STARTING_YEARS_DEADLINE_MS); });
  await Promise.race([Promise.all(head.map(c => originalYears.lookup(c, true))), deadline]);
  clearTimeout(timer);
  const unknown = head.filter(c => originalYears.known(c) === undefined).length;
  if (unknown) rlog(roomCode, 'years', `${unknown} of ${head.length} starting cards not checked in time (MusicBrainz slow) — Spotify year`);
  const fixed = head.map(c => {
    const year = originalYears.known(c);
    if (year === undefined || year === null || year >= c.releaseYear) return c;
    logYearCorrection(roomCode, c, year);
    return OriginalYears.corrected(c, year);
  });
  return [...fixed, ...cards.slice(count)];
}

/**
 * Walk the room's deck in draw order (the card in play first) and move every card's year back
 * to the song's original release, while the round runs. MusicBrainz answers about once a
 * second — far quicker than turns — so cards are corrected before anyone sees their year.
 * Cards are changed in place: turn code compares the pending card by identity.
 */
async function correctDeckYears(roomCode: string): Promise<void> {
  const round = store.get(roomCode)?.activeRound?.roundNumber;
  if (round === undefined || yearCorrections.get(roomCode) === round) return;
  yearCorrections.set(roomCode, round);
  const checked = new Set<Card>();
  // MusicBrainz couldn't be asked (throttled): try these once more when the rest is done
  const retry: Card[] = [];
  const retried = new Set<Card>();
  const stillThisRound = () => {
    const room = store.get(roomCode);
    return room?.status === 'round_active' && room.activeRound?.roundNumber === round;
  };
  // Not yet revealed: still in the deck, or in play before the flip
  const hidden = (card: Card) =>
    (liveDecks.get(roomCode) ?? []).includes(card) ||
    (pendingCards.get(roomCode) === card && store.get(roomCode)?.activeRound?.currentTurn?.phase !== 'flip');
  try {
    while (stillThisRound()) {
      const pending = pendingCards.get(roomCode);
      const target =
        pending && !checked.has(pending) && hidden(pending)
          ? pending
          : (liveDecks.get(roomCode) ?? []).find(c => !checked.has(c)) ?? retry.shift();
      if (!target) {
        rlog(roomCode, 'years', `deck checked (${checked.size} cards)`);
        return;
      }
      checked.add(target);
      if (!hidden(target)) continue;
      const year = await originalYears.lookup(target, true);
      if (year === undefined && !retried.has(target)) {
        retried.add(target);
        retry.push(target);
        continue;
      }
      if (year === null || year === undefined || year >= target.releaseYear || !stillThisRound() || !hidden(target)) continue;
      logYearCorrection(roomCode, target, year);
      target.releaseYear = year;
    }
  } finally {
    if (yearCorrections.get(roomCode) === round) yearCorrections.delete(roomCode);
  }
}

async function startTurn(roomCode: string): Promise<void> {
  // Same turn with a new song, or a new turn (the replacement count starts over)
  songReplacements.set(roomCode, replacingSong.delete(roomCode) ? (songReplacements.get(roomCode) ?? 0) + 1 : 0);

  const room = store.get(roomCode);
  if (!room?.activeRound) return;

  const deck = liveDecks.get(roomCode) ?? [];
  if (deck.length === 0) {
    rwarn(roomCode, 'turn', 'deck is empty — no turn started');
    return;
  }

  const activeId = room.activeRound.turnOrder[room.activeRound.turnIndex];

  // If player bought last turn, auto-skip their turn now
  if (room.activeRound.pendingSkips?.includes(activeId)) {
    const withoutSkip: Room = {
      ...room,
      activeRound: {
        ...room.activeRound,
        pendingSkips: room.activeRound.pendingSkips.filter(id => id !== activeId),
      },
    };
    const advanced = engine.advanceTurn(withoutSkip);
    store.set(advanced);
    rlog(roomCode, 'turn', `${nameOf(roomCode, activeId)} sits out (bought last turn)`);
    io.to(roomCode).emit('turn:auto-skipped', { playerId: activeId, reason: 'buy' });
    io.to(roomCode).emit('room:updated', advanced);
    await startTurn(roomCode);
    return;
  }

  // If the player (or every member of the team) on turn is offline, wait for them or skip
  if (!engine.isEntityConnected(room, activeId)) {
    rlog(roomCode, 'turn', `${nameOf(roomCode, activeId)} is offline — waiting ${TURN_TIMEOUT_MS / 1000}s before skipping`);
    waitingTurns.set(roomCode, activeId);
    scheduleDisconnectSkip(roomCode, activeId);
    return;
  }
  waitingTurns.delete(roomCode);

  const { card, hidden: baseHidden, remaining } = engine.drawCard(deck);
  const speaker = await playOnSpeaker(roomCode, card);
  const streamUrl = speaker ? null : await resolveTurnStreamUrl(card);
  const hidden = { ...baseHidden, streamUrl };

  liveDecks.set(roomCode, remaining);
  pendingCards.set(roomCode, card);
  pendingChallenges.set(roomCode, []);

  // Re-read: the Spotify fallback may have appended a log line while we awaited
  const latest = store.get(roomCode);
  if (!latest?.activeRound) return;
  const updatedRoom = {
    ...latest,
    activeRound: {
      ...latest.activeRound,
      deckRemaining: remaining.length,
      currentCard: hidden,
      currentTurn: {
        activeId,
        phase: 'place' as const,
        challenges: [],
      },
    },
  };
  store.set(updatedRoom);

  const turnEndsAt = turnEndsAtFor(updatedRoom);
  turnDeadlines.set(roomCode, turnEndsAt);
  const replaced = songReplacements.get(roomCode) ?? 0;
  rlog(
    roomCode,
    'turn',
    `${nameOf(roomCode, activeId)}${replaced ? ` (new song #${replaced})` : ''}: ${songOf(card)} | ` +
      `audio: ${speaker ? `full song on ${speaker.deviceName}` : `preview ${streamUrl ? 'mp3' : 'UNAVAILABLE (no mp3)'}`} | ` +
      `deck ${remaining.length} left${turnEndsAt ? ` | ${Math.round((turnEndsAt - Date.now()) / 1000)}s` : ''}`,
  );
  schedulePlaceTurnTimeout(roomCode, activeId, placeTimeoutMs(updatedRoom));

  io.to(roomCode).emit(
    'turn:started',
    buildTurnStartedPayload(room, activeId, hidden, streamUrl, turnEndsAt, speaker ? 0 : Date.now() + 600, speaker),
  );
}

function resolveAndAdvance(roomCode: string): void {
  clearPlaceTurnTimer(roomCode);
  clearChallengeTimer(roomCode);

  const room = store.get(roomCode);
  const card = pendingCards.get(roomCode);
  if (!room?.activeRound?.currentTurn || !card) return;

  const activePlayerId = room.activeRound.currentTurn.activeId;
  const placedPosition = room.activeRound.currentTurn.placedPosition ?? 0;

  // Inject challenges into currentTurn before resolving
  const roomWithChallenges = {
    ...room,
    activeRound: {
      ...room.activeRound,
      currentTurn: {
        ...room.activeRound.currentTurn,
        challenges: pendingChallenges.get(roomCode) ?? [],
      },
    },
  };

  const { room: flippedRoom, correct, winnerId } = engine.resolveFlip(roomWithChallenges, card);
  pendingCards.delete(roomCode);
  pendingChallenges.delete(roomCode);

  const challenges = roomWithChallenges.activeRound?.currentTurn?.challenges ?? [];
  const challengeResults = challenges.map((c) => ({
    challengerId: c.challengerId,
    outcome: (correct ? 'lost_token' : 'stole_card') as 'stole_card' | 'lost_token',
  }));

  rlog(
    roomCode,
    'flip',
    `${nameOf(roomCode, activePlayerId)} placed ${songOf(card)} at position ${placedPosition} → ${correct ? 'RIGHT' : 'WRONG'}` +
      (challengeResults.length
        ? ` | challenges: ${challengeResults.map(c => `${nameOf(roomCode, c.challengerId)} ${c.outcome === 'stole_card' ? 'steals it' : 'loses a coin'}`).join(', ')}`
        : ''),
  );
  const flippedWithLog = gameLog.logFlipResolution(
    flippedRoom,
    activePlayerId,
    card,
    correct,
    challengeResults,
  );

  const entityId = engine.activeEntityId(flippedWithLog, activePlayerId);
  const updatedTimeline = flippedWithLog.activeRound?.timelines[entityId]
    ?? { ownerId: entityId, cards: [] };
  const tokensUpdated = flippedWithLog.activeRound?.tokens ?? {};
  const timelines = flippedWithLog.activeRound?.timelines ?? {};

  io.to(roomCode).emit('turn:flipped', {
    card,
    correct,
    activePlayerId,
    placedPosition,
    updatedTimeline,
    timelines,
    tokensUpdated,
    challengeResults,
  });

  if (winnerId || flippedWithLog.status === 'round_ended') {
    const summary = engine.buildRoundSummary(flippedWithLog, winnerId ?? null);
    const finalRoom = {
      ...flippedWithLog,
      status: 'round_ended' as const,
      roundHistory: [...flippedWithLog.roundHistory, summary],
    };
    store.set(finalRoom);
    pauseSpeaker(finalRoom, 'round over');
    rlog(roomCode, 'round', `ended — winner ${winnerId ? nameOf(roomCode, winnerId) : 'none (deck empty?)'}`);
    io.to(roomCode).emit('room:updated', finalRoom);
    io.to(roomCode).emit('round:ended', { winnerId: winnerId ?? null, summary });
    return;
  }

  // Store the flip now so joins and kicks during the reveal build on it
  store.set(flippedWithLog);
  scheduleAdvanceAfterReveal(roomCode, FLIP_REVEAL_DISPLAY_MS);
}

/** After the reveal: next player/team, next turn. */
function scheduleAdvanceAfterReveal(roomCode: string, delayMs: number): void {
  clearFlipAdvanceTimer(roomCode);
  const timer = setTimeout(() => {
    flipAdvanceTimers.delete(roomCode);
    const current = store.get(roomCode);
    if (!current?.activeRound || current.status !== 'round_active') return;
    // Latest state, not the flip snapshot: players may have joined or been removed meanwhile
    const advancedRoom = engine.advanceTurn(current);
    store.set(advancedRoom);
    io.to(roomCode).emit('room:updated', advancedRoom);
    void startTurn(roomCode);
  }, delayMs);
  flipAdvanceTimers.set(roomCode, timer);
}

// ---------------------------------------------------------------------------
// Socket.io
// ---------------------------------------------------------------------------

io.on('connection', (socket) => {
  const auth = socket.handshake.auth as SocketAuth;
  // Reassigned when room:join takes over an offline player with the same name
  let sessionId = auth.sessionId;
  const displayName = (auth.displayName ?? '').trim().slice(0, 24) || 'Anonymous';

  console.log(`Client connected: ${socket.id} (session: ${sessionId}, name: ${displayName})`);

  // ------------------------------------------------------------------
  // room:create
  // ------------------------------------------------------------------
  socket.on('room:create', (data) => {
    try {
      const room = engine.createRoom(sessionId, displayName, data.topic);
      store.set(room);
      socket.join(room.code);
      socketSession.set(socket.id, { sessionId, roomCode: room.code });

      socket.emit('room:created', { roomCode: room.code, room, sessionId });
      io.to(room.code).emit('room:updated', room);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Failed to create room');
    }
  });

  // ------------------------------------------------------------------
  // room:join
  // ------------------------------------------------------------------
  socket.on('room:join', (data) => {
    try {
      const existing = store.get(data.roomCode.toUpperCase());
      if (!existing) { socket.emit('error', 'Room not found'); return; }

      // The name is the identity within a room: an offline namesake is taken over
      // (timeline, tokens, team), an online one blocks the name.
      const namesake = engine.findPlayerByName(existing, displayName);
      if (namesake && namesake.id !== sessionId) {
        if (namesake.isConnected) {
          socket.emit('error', `The name "${namesake.displayName}" is already taken in this room`);
          return;
        }
        sessionId = namesake.id;
      }

      let updatedRoom: Room;
      if (existing.players[sessionId] && existing.status === 'round_active') {
        // Player reconnecting mid-game — just mark them connected again
        updatedRoom = engine.markReconnected(existing, sessionId);
      } else {
        updatedRoom = engine.addPlayer(existing, sessionId, displayName);
      }
      store.set(updatedRoom);
      socket.join(updatedRoom.code);
      socketSession.set(socket.id, { sessionId, roomCode: updatedRoom.code });

      // Cancel any pending deletion for this room
      const pendingDelete = pendingDeletes.get(updatedRoom.code);
      if (pendingDelete) { clearTimeout(pendingDelete); pendingDeletes.delete(updatedRoom.code); }

      // Cancel any pending disconnect-skip timer for this player
      const pendingDisconnect = disconnectTimers.get(sessionId);
      if (pendingDisconnect) {
        clearTimeout(pendingDisconnect);
        disconnectTimers.delete(sessionId);
      }

      socket.emit('room:joined', { roomCode: updatedRoom.code, room: updatedRoom, sessionId });
      io.to(updatedRoom.code).emit('room:updated', updatedRoom);

      // Their turn came up while they were away: start it now instead of waiting for the skip
      const waitingFor = waitingTurns.get(updatedRoom.code);
      if (waitingFor && engine.isEntityConnected(updatedRoom, waitingFor)) {
        waitingTurns.delete(updatedRoom.code);
        const skipTimer = disconnectTimers.get(waitingFor);
        if (skipTimer) { clearTimeout(skipTimer); disconnectTimers.delete(waitingFor); }
        void startTurn(updatedRoom.code);
        return;
      }
      void emitTurnSnapshot(socket, updatedRoom);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Failed to join room');
    }
  });

  // ------------------------------------------------------------------
  // room:observe — TV / observer screen
  // ------------------------------------------------------------------
  socket.on('room:observe', (data) => {
    const room = store.get(String(data.roomCode ?? '').toUpperCase());
    if (!room) { socket.emit('error', 'Room not found'); return; }
    socket.join(room.code);
    observerSockets.set(socket.id, room.code);
    setObserverCount(room.code);
    const current = store.get(room.code) ?? room;
    socket.emit('room:observing', { roomCode: current.code, room: current });
    void emitTurnSnapshot(socket, current);
  });

  // ------------------------------------------------------------------
  // room:leave
  // ------------------------------------------------------------------
  socket.on('room:leave', () => {
    const session = socketSession.get(socket.id);
    if (!session) return;
    socketSession.delete(socket.id);
    socket.leave(session.roomCode);

    const room = store.get(session.roomCode);
    if (!room) return;
    const updatedRoom = engine.removePlayer(room, sessionId);
    if (Object.keys(updatedRoom.players).length === 0) {
      purgeRoomRuntime(session.roomCode);
      store.delete(session.roomCode);
      return;
    }
    store.set(updatedRoom);
    io.to(session.roomCode).emit('room:updated', updatedRoom);
    if (engine.allParticipantsOffline(updatedRoom)) {
      scheduleEmptyRoomDeletion(session.roomCode);
    } else if (
      updatedRoom.status === 'round_active' &&
      updatedRoom.activeRound?.turnOrder[updatedRoom.activeRound.turnIndex] === sessionId &&
      updatedRoom.activeRound.currentTurn?.phase === 'place'
    ) {
      scheduleDisconnectSkip(session.roomCode, sessionId);
    }
  });

  // ------------------------------------------------------------------
  // room:kick — owner removes a player, online or offline
  // ------------------------------------------------------------------
  socket.on('room:kick', (data) => {
    const session = socketSession.get(socket.id);
    if (!session) return;
    const room = store.get(session.roomCode);
    if (!room) return;
    if (room.ownerId !== sessionId) { socket.emit('error', 'Only the room owner can remove players'); return; }

    const target = room.players[data.playerId];
    let result: engine.KickResult;
    try {
      result = engine.kickPlayer(room, data.playerId);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Failed to remove player');
      return;
    }

    const roomCode = room.code;
    const kickedId = data.playerId;
    let updated = result.room;
    if (room.status === 'round_active' && target) updated = gameLog.logKick(updated, target.displayName);

    const pendingDisconnect = disconnectTimers.get(kickedId);
    if (pendingDisconnect) { clearTimeout(pendingDisconnect); disconnectTimers.delete(kickedId); }
    const challenges = pendingChallenges.get(roomCode);
    if (challenges) pendingChallenges.set(roomCode, challenges.filter(c => c.challengerId !== kickedId));

    // Their turn ends unplayed: drop the drawn card and every timer, then start the next turn
    if (result.wasOnTurn) {
      if (result.removedEntityId) {
        const t = disconnectTimers.get(result.removedEntityId);
        if (t) { clearTimeout(t); disconnectTimers.delete(result.removedEntityId); }
      }
      clearPlaceTurnTimer(roomCode);
      clearChallengeTimer(roomCode);
      clearFlipAdvanceTimer(roomCode);
      pendingCards.delete(roomCode);
      pendingChallenges.delete(roomCode);
      waitingTurns.delete(roomCode);
    }

    store.set(updated);
    // Tell the room first (the kicked device listens for its own id), then detach its sockets
    io.to(roomCode).emit('player:kicked', { playerId: kickedId });
    for (const [socketId, s] of socketSession) {
      if (s.sessionId !== kickedId || s.roomCode !== roomCode) continue;
      socketSession.delete(socketId);
      io.sockets.sockets.get(socketId)?.leave(roomCode);
    }
    io.to(roomCode).emit('room:updated', updated);
    if (result.wasOnTurn && updated.status === 'round_active') void startTurn(roomCode);
  });

  // ------------------------------------------------------------------
  // round:start
  // ------------------------------------------------------------------
  socket.on('round:start', async (data) => {
    const session = socketSession.get(socket.id);
    if (!session) return;

    const room = store.get(session.roomCode);
    if (!room) { socket.emit('error', 'Room not found'); return; }
    if (room.ownerId !== sessionId) { socket.emit('error', 'Only the room owner can start the round'); return; }
    if (room.status !== 'lobby' && room.status !== 'round_ended') {
      socket.emit('error', 'Round already active'); return;
    }

    try {
      const requestedCards = Math.floor(Number(data.cardsToWin ?? CARDS_TO_WIN_DEFAULT));
      const cardsToWin = Number.isFinite(requestedCards)
        ? Math.max(CARDS_TO_WIN_MIN, requestedCards)
        : CARDS_TO_WIN_DEFAULT;
      const turnSeconds = data.turnSeconds === undefined || !TURN_SECONDS_OPTIONS.includes(data.turnSeconds)
        ? TURN_SECONDS_DEFAULT
        : data.turnSeconds;
      const config: RoundConfig = {
        playlistLabel: data.playlistLabel,
        mode: data.mode,
        cardsToWin,
        turnSeconds,
        tokensEnabled: data.tokensEnabled ?? true,
      };

      const fetchedCards = data.playlistLabel
        ? await spotify.getTracksForLabel(data.playlistLabel)
        : await spotify.getRandomTracks(50);

      if (fetchedCards.length < Object.keys(room.players).length + 5) {
        socket.emit('error', 'Not enough tracks available to start'); return;
      }
      rlog(
        session.roomCode,
        'round',
        `start: mode ${config.mode}, ${cardsToWin} to win, ${turnSeconds ?? '∞'}s/turn, deck "${data.playlistLabel ?? 'random'}" → ${fetchedCards.length} cards, audio ${room.audio.mode}${room.audio.spotify ? ` (${room.audio.spotify.accountName} on ${room.audio.spotify.deviceName ?? 'no device'})` : ''}`,
      );
      // One starting card per player (or per team — fewer)
      const cards = await correctStartingCards(session.roomCode, fetchedCards, Object.keys(room.players).length);

      // The room may have changed while we waited for Spotify / MusicBrainz
      const latestRoom = store.get(session.roomCode);
      if (!latestRoom || (latestRoom.status !== 'lobby' && latestRoom.status !== 'round_ended')) return;
      const { room: initedRoom, deck } = engine.initRound(latestRoom, config, cards);
      const initedWithLog = gameLog.logRoundStarted(initedRoom);
      liveDecks.set(session.roomCode, deck);
      store.set(initedWithLog);
      void correctDeckYears(session.roomCode);

      io.to(session.roomCode).emit('round:started', { room: initedWithLog });
      io.to(session.roomCode).emit('room:updated', initedWithLog);

      await startTurn(session.roomCode);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Failed to start round');
    }
  });

  // ------------------------------------------------------------------
  // playlist:preview
  // ------------------------------------------------------------------
  socket.on('playlist:preview', async (data) => {
    const session = socketSession.get(socket.id);
    if (!session) return;

    const room = store.get(session.roomCode);
    if (!room) { socket.emit('error', 'Room not found'); return; }
    if (room.ownerId !== sessionId) { socket.emit('error', 'Only the room owner can preview tracks'); return; }

    try {
      const fetched = await spotify.getTracksForLabel(data.playlistLabel);
      // Years MusicBrainz already knows; look up the rest now so the round starts with them
      originalYears.warm(fetched);
      const cards = fetched.map(c => OriginalYears.corrected(c, originalYears.known(c) ?? null));
      socket.emit('playlist:previewed', { cards });
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Failed to fetch tracks for preview');
    }
  });

  // ------------------------------------------------------------------
  // turn:place
  // ------------------------------------------------------------------
  socket.on('turn:place', (data) => {
    const session = socketSession.get(socket.id);
    if (!session) return;

    const room = store.get(session.roomCode);
    if (!room?.activeRound) return;

    if (!engine.isActiveParticipant(room, sessionId)) { socket.emit('error', 'Not your turn'); return; }

    try {
      clearPlaceTurnTimer(session.roomCode);
      const challengeEndsAt = Date.now() + CHALLENGE_WINDOW_MS;
      const placedRoom = engine.applyPlacement(room, sessionId, data.position, CHALLENGE_WINDOW_MS);
      const placedWithLog = gameLog.logPlacement(placedRoom, sessionId);
      store.set(placedWithLog);
      rlog(session.roomCode, 'turn', `${nameOf(session.roomCode, sessionId)} placed at position ${data.position}`);

      io.to(session.roomCode).emit('turn:placed', {
        position: data.position,
        activePlayerId: sessionId,
        challengeEndsAt,
      });
      io.to(session.roomCode).emit('room:updated', placedWithLog);

      clearChallengeTimer(session.roomCode);
      const roomCode = session.roomCode;
      const timer = setTimeout(() => resolveAndAdvance(roomCode), CHALLENGE_WINDOW_MS);
      challengeTimers.set(roomCode, timer);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Placement failed');
    }
  });

  // ------------------------------------------------------------------
  // turn:challenge
  // ------------------------------------------------------------------
  socket.on('turn:challenge', () => {
    const session = socketSession.get(socket.id);
    if (!session) return;

    const room = store.get(session.roomCode);
    if (!room?.activeRound?.currentTurn) return;

    const { currentTurn } = room.activeRound;
    if (currentTurn.phase !== 'challenge') { socket.emit('error', 'Not in challenge phase'); return; }
    if (room.players[sessionId]?.isSpectator) {
      socket.emit('error', 'Spectators cannot challenge');
      return;
    }
    if (engine.isActiveParticipant(room, sessionId)) { socket.emit('error', 'Cannot challenge your own placement'); return; }

    const challenges = pendingChallenges.get(session.roomCode) ?? [];
    if (challenges.some((c) => c.challengerId === sessionId)) {
      socket.emit('error', 'You already shouted HITSTER!');
      return;
    }
    challenges.push({ challengerId: sessionId });
    pendingChallenges.set(session.roomCode, challenges);

    // Mirror into room state so room:updated doesn't wipe the client's "already challenged"
    const withChallenge: Room = {
      ...room,
      activeRound: { ...room.activeRound, currentTurn: { ...currentTurn, challenges: [...challenges] } },
    };
    const withLog = gameLog.logChallenge(withChallenge, sessionId);
    store.set(withLog);
    io.to(session.roomCode).emit('turn:challenged', { challengerId: sessionId });
    io.to(session.roomCode).emit('room:updated', withLog);
  });

  // ------------------------------------------------------------------
  // turn:skip
  // ------------------------------------------------------------------
  socket.on('turn:skip', () => {
    const session = socketSession.get(socket.id);
    if (!session) return;

    const room = store.get(session.roomCode);
    if (!room?.activeRound) return;

    if (!engine.isActiveParticipant(room, sessionId)) { socket.emit('error', 'Not your turn'); return; }

    try {
      clearPlaceTurnTimer(session.roomCode);
      clearChallengeTimer(session.roomCode);
      const skippedRoom = engine.applySkip(room, sessionId);
      const skippedWithLog = gameLog.logSkip(skippedRoom, sessionId);
      rlog(session.roomCode, 'turn', `${nameOf(session.roomCode, sessionId)} spent a coin to skip ${pendingCards.get(session.roomCode) ? songOf(pendingCards.get(session.roomCode)!) : ''}`);
      pendingCards.delete(session.roomCode);
      store.set(skippedWithLog);
      io.to(session.roomCode).emit('room:updated', skippedWithLog);
      startTurn(session.roomCode);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Skip failed');
    }
  });

  // ------------------------------------------------------------------
  // turn:name
  // ------------------------------------------------------------------
  socket.on('turn:name', (data) => {
    const session = socketSession.get(socket.id);
    if (!session) return;

    const room = store.get(session.roomCode);
    if (!room?.activeRound) return;

    const card = pendingCards.get(session.roomCode);
    if (!card) return;
    if (!engine.isActiveParticipant(room, sessionId)) { socket.emit('error', 'Not your turn'); return; }
    if (room.activeRound.currentTurn?.named) return; // already named this turn

    const titleArtistMatch = naming.titleMatches(data.title, card.title) && naming.artistMatches(data.artist, card.artist);
    const mode = room.activeRound.config.mode;

    // Expert requires exact year too
    const yearMatch = mode !== 'expert' || data.year === card.releaseYear;
    const correct = titleArtistMatch && yearMatch;

    if (correct) {
      const turn = room.activeRound.currentTurn;
      if (!turn) return;
      // Mark the turn as named: Pro/Expert need it to keep the card, and one bonus per turn
      const named: Room = { ...room, activeRound: { ...room.activeRound, currentTurn: { ...turn, named: true } } };
      const bonusAvailable = mode !== 'pro' && mode !== 'expert' && room.activeRound.config.tokensEnabled;
      if (!bonusAvailable) {
        const updatedRoom = gameLog.logNamed(named, sessionId, false, false);
        store.set(updatedRoom);
        io.to(session.roomCode).emit('room:updated', updatedRoom);
      } else {
        // Original/Cooperative: naming bonus (+1 token, max 5)
        const withBonus = engine.applyNamingBonus(named, sessionId);
        const before = room.activeRound.tokens;
        const after = withBonus.activeRound?.tokens ?? {};
        const gained = Object.keys(after).some(k => (after[k] ?? 0) > (before[k] ?? 0));
        const updatedRoom = gameLog.logNamed(withBonus, sessionId, gained, true);
        store.set(updatedRoom);
        io.to(session.roomCode).emit('turn:named', { playerId: sessionId, tokensUpdated: after });
        io.to(session.roomCode).emit('room:updated', updatedRoom);
      }
    }
  });

  // ------------------------------------------------------------------
  // turn:buy
  // ------------------------------------------------------------------
  socket.on('turn:buy', () => {
    const session = socketSession.get(socket.id);
    if (!session) return;

    const room = store.get(session.roomCode);
    if (!room?.activeRound) return;

    if (!engine.isActiveParticipant(room, sessionId)) { socket.emit('error', 'Not your turn'); return; }

    const card = pendingCards.get(session.roomCode);
    if (!card) { socket.emit('error', 'No card to buy'); return; }

    try {
      const bought = engine.applyBuy(room, sessionId, card);
      rlog(session.roomCode, 'turn', `${nameOf(session.roomCode, sessionId)} bought ${songOf(card)}`);
      const updatedRoom = gameLog.logBuy(bought, room.activeRound.currentTurn?.activeId ?? sessionId);
      store.set(updatedRoom);
      pendingChallenges.set(session.roomCode, []);
      const tokensUpdated = updatedRoom.activeRound?.tokens ?? {};
      io.to(session.roomCode).emit('turn:bought', { playerId: sessionId, tokensUpdated });
      io.to(session.roomCode).emit('room:updated', updatedRoom);
      // The bought card is revealed in its spot right away — no challenge window
      resolveAndAdvance(session.roomCode);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Buy failed');
    }
  });

  // ------------------------------------------------------------------
  // team:create
  // ------------------------------------------------------------------
  socket.on('team:create', (data) => {
    const session = socketSession.get(socket.id);
    if (!session) return;
    const room = store.get(session.roomCode);
    if (!room) return;
    try {
      const teamId = randomUUID().slice(0, 8);
      const updatedRoom = engine.createTeam(room, teamId, data.name, sessionId);
      store.set(updatedRoom);
      io.to(session.roomCode).emit('room:updated', updatedRoom);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Failed to create team');
    }
  });

  // ------------------------------------------------------------------
  // team:join
  // ------------------------------------------------------------------
  socket.on('team:join', (data) => {
    const session = socketSession.get(socket.id);
    if (!session) return;
    const room = store.get(session.roomCode);
    if (!room) return;
    try {
      const updatedRoom = engine.joinTeam(room, data.teamId, sessionId);
      store.set(updatedRoom);
      io.to(session.roomCode).emit('room:updated', updatedRoom);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Failed to join team');
    }
  });

  // ------------------------------------------------------------------
  // team:leave
  // ------------------------------------------------------------------
  socket.on('team:leave', () => {
    const session = socketSession.get(socket.id);
    if (!session) return;
    const room = store.get(session.roomCode);
    if (!room) return;
    try {
      const updatedRoom = engine.leaveTeam(room, sessionId);
      store.set(updatedRoom);
      io.to(session.roomCode).emit('room:updated', updatedRoom);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Failed to leave team');
    }
  });

  // ------------------------------------------------------------------
  // room:end
  // ------------------------------------------------------------------
  socket.on('room:end', () => {
    const session = socketSession.get(socket.id);
    if (!session) return;
    const room = store.get(session.roomCode);
    if (!room) return;
    if (room.ownerId !== sessionId) { socket.emit('error', 'Only the room owner can end the game'); return; }
    const endedRoom = engine.endGame(room);
    store.set(endedRoom);
    pauseSpeaker(endedRoom);
    io.to(session.roomCode).emit('room:updated', endedRoom);
  });

  // ------------------------------------------------------------------
  // audio:* — owner (or whoever linked Spotify) picks previews on every device vs. full songs
  // ------------------------------------------------------------------
  const ownedRoom = (): Room | null => {
    const session = socketSession.get(socket.id);
    const room = session ? store.get(session.roomCode) : undefined;
    if (!room) return null;
    if (!engine.canManageAudio(room, sessionId)) {
      socket.emit('error', 'Only the room owner can change the audio');
      return null;
    }
    return room;
  };

  socket.on('audio:set-mode', (data) => {
    const room = ownedRoom();
    if (!room) return;
    try {
      const updated = engine.setAudioMode(room, data.mode === 'spotify' ? 'spotify' : 'previews');
      if (updated.audio.mode === room.audio.mode) return;
      const before = turnSpeakers.get(room.code) ?? null;
      rlog(room.code, 'audio', `${nameOf(room.code, sessionId)} switched to ${updated.audio.mode === 'spotify' ? 'full songs' : 'previews'}`);
      if (updated.audio.mode === 'previews') pauseSpeaker(updated, 'switched to previews');
      store.set(updated);
      io.to(room.code).emit('room:updated', updated);
      // Takes effect on the turn that's playing, not only the next one
      void retuneTurnAudio(room.code, before);
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Could not change audio');
    }
  });

  socket.on('audio:list-devices', async () => {
    const room = ownedRoom();
    if (!room) return;
    try {
      const devices = await spotifyConnect.listDevices(room.code);
      rlog(room.code, 'audio', `devices: ${devices.map(d => `${d.name} (${d.type}${d.isActive ? ', active' : ''})`).join(', ') || 'none'}`);
      socket.emit('audio:devices', { devices });
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Could not load Spotify devices');
    }
  });

  socket.on('audio:select-device', async (data) => {
    const room = ownedRoom();
    if (!room) return;
    try {
      const device = (await spotifyConnect.listDevices(room.code)).find(d => d.id === data.deviceId);
      if (!device) {
        rwarn(room.code, 'audio', `picked device ${String(data.deviceId).slice(0, 8)} is not in the device list`);
        socket.emit('error', 'That Spotify device is not available — open Spotify on it and refresh'); return;
      }
      const latest = store.get(room.code);
      if (!latest) return;
      const updated = engine.setSpotifyDevice(latest, device.id, device.name);
      store.set(updated);
      rlog(room.code, 'audio', `${nameOf(room.code, sessionId)} picked device ${device.name} (${device.type}, ${device.id.slice(0, 8)})`);
      io.to(room.code).emit('room:updated', updated);
      // Move the song that's playing to the new device
      if (latest.audio.spotify?.deviceId !== device.id && updated.audio.mode === 'spotify') {
        void retuneTurnAudio(room.code);
      }
    } catch (err) {
      socket.emit('error', err instanceof Error ? err.message : 'Could not select the Spotify device');
    }
  });

  // TV screen: in-browser Spotify player (Web Playback SDK)
  socket.on('audio:player-token', async (ack) => {
    if (typeof ack !== 'function') return;
    const roomCode = observerSockets.get(socket.id);
    if (!roomCode || !spotifyConnect.isLinked(roomCode)) { ack({ ok: false, reason: 'not_linked' }); return; }
    try {
      const token = await spotifyConnect.playerToken(roomCode);
      rlog(roomCode, 'tv', 'player token handed to the TV');
      ack({ ok: true, ...token });
    } catch (err) {
      rwarn(roomCode, 'tv', `player token failed: ${errText(err)}`);
      const missing = err instanceof SpotifyConnectError && err.code === 'missing_scope';
      ack({ ok: false, reason: missing ? 'missing_scope' : 'failed' });
    }
  });

  socket.on('audio:tv-ready', (data) => {
    const roomCode = observerSockets.get(socket.id);
    const room = roomCode ? store.get(roomCode) : undefined;
    if (!room || !room.audio.spotify || typeof data?.deviceId !== 'string') return;
    const previousTv = tvDevices.get(room.code);
    tvDevices.set(room.code, data.deviceId);
    rlog(room.code, 'tv', `TV player ready as Spotify device ${String(data.deviceId).slice(0, 8)} (room device: ${room.audio.spotify.deviceName ?? 'none'})`);
    // Take over when nothing is picked yet, or the TV reloaded (its old device is gone)
    const current = room.audio.spotify.deviceId;
    if (current !== null && current !== previousTv) return;
    const name = String(data.deviceName ?? 'TV').slice(0, 60);
    const updated = engine.setSpotifyDevice(room, data.deviceId, name);
    store.set(updated);
    io.to(room.code).emit('room:updated', updated);
  });

  socket.on('audio:restore-login', async (data) => {
    const session = socketSession.get(socket.id);
    const room = session ? store.get(session.roomCode) : undefined;
    if (!room || typeof data?.link !== 'string') return;
    if (!spotifyConnect.configured || process.env.TEST_MODE === 'true') {
      socket.emit('error', 'Spotify is not configured on this server');
      return;
    }
    if (!engine.canLinkSpotify(room, sessionId)) {
      socket.emit('error', 'Spotify is already connected by another player');
      return;
    }
    try {
      const saved = await spotifyConnect.restoreLogin(room.code, data.link);
      const latest = store.get(room.code);
      if (!latest) { spotifyConnect.unlink(room.code); return; }
      const updated = engine.setSpotifyAccount(latest, saved.accountName, sessionId);
      store.set(updated);
      io.to(room.code).emit('room:updated', updated);
      rlog(room.code, 'audio', `${nameOf(room.code, sessionId)} linked Spotify ${saved.accountName} (saved login)`);
      socket.emit('audio:login-saved', saved);
    } catch (err) {
      rwarn(room.code, 'audio', `saved Spotify login of ${nameOf(room.code, sessionId)} failed: ${errText(err)}`);
      socket.emit('audio:login-expired');
      socket.emit('error', 'Your saved Spotify login expired — connect Spotify again');
    }
  });

  // Diagnostics from the browser (rate-limited, shortened)
  let clientLogTimes: number[] = [];
  socket.on('debug:log', (data) => {
    const now = Date.now();
    clientLogTimes = clientLogTimes.filter(t => now - t < 60_000);
    if (clientLogTimes.length >= 60) return;
    clientLogTimes.push(now);
    const session = socketSession.get(socket.id);
    const roomCode = session?.roomCode ?? observerSockets.get(socket.id) ?? '----';
    const who = session ? nameOf(roomCode, session.sessionId) : observerSockets.has(socket.id) ? 'TV' : 'lobby';
    const area = String(data?.area ?? '').replace(/[^\w-]/g, '').slice(0, 20) || 'client';
    const message = String(data?.message ?? '').replace(/[\r\n]+/g, ' ').slice(0, 400);
    console.log(`[${roomCode}] client ${who} ${area}: ${message}`);
  });

  socket.on('audio:unlink', () => {
    const room = ownedRoom();
    if (!room) return;
    const hadSpeaker = turnSpeakers.has(room.code);
    rlog(room.code, 'audio', `${nameOf(room.code, sessionId)} disconnected Spotify`);
    pauseSpeaker(room, 'Spotify disconnected');
    spotifyConnect.unlink(room.code);
    const updated = engine.setSpotifyAccount(room, null);
    store.set(updated);
    io.to(room.code).emit('room:updated', updated);
    if (hadSpeaker) void broadcastTurnAudio(room.code);
  });

  // ------------------------------------------------------------------
  // disconnect
  // ------------------------------------------------------------------
  socket.on('disconnect', () => {
    console.log(`Client disconnected: ${socket.id} (session: ${sessionId})`);

    const observedRoom = observerSockets.get(socket.id);
    if (observedRoom) {
      observerSockets.delete(socket.id);
      setObserverCount(observedRoom);
      return;
    }

    const session = socketSession.get(socket.id);
    socketSession.delete(socket.id);
    if (!session) return;

    const room = store.get(session.roomCode);
    if (!room) return;

    // A stale socket closing late (phone dropped, player already rejoined) must not mark them offline
    const stillConnected = [...socketSession.values()].some(
      s => s.sessionId === sessionId && s.roomCode === session.roomCode,
    );
    if (stillConnected) return;

    const updatedRoom = engine.markDisconnected(room, sessionId);
    store.set(updatedRoom);
    io.to(session.roomCode).emit('room:updated', updatedRoom);

    if (engine.allParticipantsOffline(updatedRoom)) {
      scheduleEmptyRoomDeletion(session.roomCode);
    } else {
      // Auto-skip only while they must listen and place — not during the challenge window
      const currentTurn = updatedRoom.activeRound?.currentTurn;
      if (
        updatedRoom.status === 'round_active' &&
        updatedRoom.activeRound?.turnOrder[updatedRoom.activeRound.turnIndex] === sessionId &&
        currentTurn?.phase === 'place'
      ) {
        scheduleDisconnectSkip(session.roomCode, sessionId);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Restart handoff — running games survive a server update (see rooms/handoff.ts)
// ---------------------------------------------------------------------------

/** Where the old server leaves the rooms for the new one; unset = no handoff (dev) */
const HANDOFF_FILE = process.env.HANDOFF_FILE ?? '';
/** After a restart players get this long to reconnect before their turn is skipped */
const RESTORE_GRACE_MS = 45_000;

function captureHandoff(): Handoff {
  const runtime: Record<string, RoomRuntime> = {};
  for (const room of store.getAll()) {
    const code = room.code;
    runtime[code] = {
      deck: liveDecks.get(code) ?? [],
      pendingCard: pendingCards.get(code) ?? null,
      challenges: pendingChallenges.get(code) ?? [],
      turnDeadline: turnDeadlines.get(code) ?? null,
      speaker: turnSpeakers.get(code) ?? null,
      waitingFor: waitingTurns.get(code) ?? null,
      songReplacements: songReplacements.get(code) ?? 0,
      tvDevice: tvDevices.get(code) ?? null,
      spotifyLink: spotifyConnect.exportLink(code),
    };
  }
  return {
    version: HANDOFF_VERSION,
    savedAt: Date.now(),
    rooms: store.getAll(),
    runtime,
    years: originalYears.exportCache(),
  };
}

/** Pick a restored round up where it stopped: timers, waiting turns, deck years. */
function resumeRound(room: Room, rt: RoomRuntime | undefined, pausedMs: number): string {
  const code = room.code;
  const ar = room.activeRound;
  if (room.status !== 'round_active' || !ar) return room.status;
  const activeId = ar.turnOrder[ar.turnIndex];
  const turn = ar.currentTurn;
  const card = pendingCards.get(code);
  void correctDeckYears(code);

  if (rt?.waitingFor) {
    waitingTurns.set(code, rt.waitingFor);
    scheduleDisconnectSkip(code, rt.waitingFor, RESTORE_GRACE_MS);
    return `waiting for ${nameOf(code, rt.waitingFor)}`;
  }
  if (!card || !turn) {
    // Between turns: the reveal was showing (or the next turn was being started)
    if (turn?.phase === 'flip') {
      scheduleAdvanceAfterReveal(code, 1500);
      return 'reveal → next turn';
    }
    setTimeout(() => void startTurn(code), 1500);
    return 'starting a turn';
  }
  if (turn.phase === 'place') {
    // The pause doesn't count against the player
    const deadline = rt?.turnDeadline != null ? rt.turnDeadline + pausedMs : null;
    turnDeadlines.set(code, deadline);
    schedulePlaceTurnTimeout(code, activeId, deadline === null ? null : Math.max(deadline - Date.now(), 5000));
    // Everyone is offline until their browser reconnects — skip only if they don't come back
    if (room.players[activeId]) scheduleDisconnectSkip(code, activeId, RESTORE_GRACE_MS);
    return `${nameOf(code, activeId)} placing${deadline ? `, ${Math.round((deadline - Date.now()) / 1000)}s left` : ''}`;
  }
  if (turn.phase === 'challenge') {
    const remaining = Math.max((turn.challengeDeadline ?? 0) - Date.now(), 1500);
    clearChallengeTimer(code);
    challengeTimers.set(code, setTimeout(() => resolveAndAdvance(code), remaining));
    return 'challenge window';
  }
  scheduleAdvanceAfterReveal(code, 1500);
  return 'reveal → next turn';
}

function restoreHandoff(handoff: Handoff): void {
  const pausedMs = Date.now() - handoff.savedAt;
  originalYears.importCache(handoff.years);
  for (const saved of handoff.rooms) {
    const code = saved.code;
    const rt = handoff.runtime[code];
    // Nobody is connected to this new process yet — browsers reconnect and rejoin by themselves
    let room: Room = { ...saved, observers: 0 };
    for (const id of Object.keys(room.players)) room = engine.markDisconnected(room, id);
    store.set(room);
    if (rt) {
      liveDecks.set(code, rt.deck);
      if (rt.pendingCard) pendingCards.set(code, rt.pendingCard);
      pendingChallenges.set(code, rt.challenges);
      if (rt.speaker) turnSpeakers.set(code, rt.speaker);
      songReplacements.set(code, rt.songReplacements);
      if (rt.tvDevice) tvDevices.set(code, rt.tvDevice);
      if (rt.spotifyLink && !spotifyConnect.importLink(code, rt.spotifyLink)) {
        rwarn(code, 'handoff', 'Spotify login could not be restored — connect Spotify again');
      }
    }
    const state = resumeRound(room, rt, pausedMs);
    // Deleted as usual if nobody comes back
    scheduleEmptyRoomDeletion(code);
    rlog(code, 'handoff', `restored (${state}; ${Object.keys(room.players).length} players, deck ${rt?.deck.length ?? 0})`);
  }
  console.log(`[handoff] restored ${handoff.rooms.length} room(s), server was away ${Math.round(pausedMs / 1000)}s`);
}

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const rooms = store.getAll().length;
  if (HANDOFF_FILE && rooms > 0) {
    try {
      writeHandoff(HANDOFF_FILE, captureHandoff());
      console.log(`[handoff] ${signal}: saved ${rooms} room(s) for the next server`);
    } catch (err) {
      console.warn(`[handoff] ${signal}: could not save the rooms: ${errText(err)}`);
    }
  } else {
    console.log(`[handoff] ${signal}: ${rooms} room(s), ${HANDOFF_FILE ? 'nothing to save' : 'HANDOFF_FILE not set'}`);
  }
  // No io.close(): its disconnect events would change the rooms after they were saved
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (HANDOFF_FILE) {
  const handoff = takeHandoff(HANDOFF_FILE);
  if (handoff) restoreHandoff(handoff);
}

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

const PORT = parseInt(process.env.PORT || '3000', 10);
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Hitster Online server running on port ${PORT}`);
});
