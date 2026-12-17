// ============================================================
// Hitster Online — Shared TypeScript Types
// Imported by both server and client. Define ALL types here.
// ============================================================

// ----------------------------
// Core domain types
// ----------------------------

export type GameMode = 'original' | 'pro' | 'expert' | 'cooperative';
export type RoomStatus = 'lobby' | 'round_active' | 'round_ended' | 'game_over';
export type TurnPhase = 'place' | 'challenge' | 'flip';
export type TokenStrategy = 'hoard' | 'spend' | 'balanced';

export interface Player {
  id: string;         // sessionId (UUID, generated client-side)
  displayName: string; // unique per room (case-insensitive) — also the rejoin key
  isConnected: boolean;
  missedTurns: number;
  isSpectator?: boolean; // true when player joins a ROUND_ACTIVE room
}

export interface Team {
  id: string;
  name: string;
  playerIds: string[];
}

/** Full card — year revealed. Used after flip, on starting cards, and in timelines. */
export interface Card {
  trackId: string;
  title: string;
  artist: string;
  releaseYear: number;
  /** Spotify play page URL used during turns. */
  previewUrl: string;
  /** 30s MP3 preview when Spotify provides one (playlist preview modal, etc.). */
  streamUrl?: string | null;
  albumArt: string;
  /** Spotify artist genre tags (from artist profile). */
  genres?: string[];
}

/** Hidden card — sent to clients when the turn starts. Year/title/artist hidden until flip. */
export type CardHidden = Pick<Card, 'trackId' | 'previewUrl' | 'albumArt' | 'streamUrl'>;

export interface Timeline {
  ownerId: string;   // playerId or teamId
  cards: Card[];     // chronological order: oldest (index 0) → newest
}

export interface RoundConfig {
  playlistLabel?: string;     // Spotify playlist label / genre tag
  mode: GameMode;
  cardsToWin: number;         // default 6, min 1, no max
  turnSeconds: number | null; // time to place before auto-skip; null = no limit
  tokensEnabled: boolean;     // false disables all token mechanics
}

export interface RoundSummary {
  winnerId: string | null;    // playerId, teamId, or null (cooperative loss / deck empty tie)
  mode: GameMode;
  roundNumber: number;
}

/** Where turn audio plays. 'previews': 30s MP3 on every device. 'spotify': full songs on one Spotify Connect device. */
export type AudioMode = 'previews' | 'spotify';

/** A Spotify Connect device of the linked account (GET /me/player/devices). */
export interface SpotifyDevice {
  id: string;
  name: string;
  type: string;        // 'Smartphone', 'Computer', 'Speaker', 'TV', …
  isActive: boolean;
}

/**
 * Room audio output. Spotify tokens never appear here — the server keeps them out of
 * the broadcast room state.
 */
export interface RoomAudio {
  mode: AudioMode;
  /** Set while a Spotify (Premium) account is linked to the room */
  spotify?: {
    accountName: string;
    /** Player (sessionId) who linked the account — may manage it like the owner */
    linkedBy: string;
    deviceId: string | null;
    deviceName: string | null;
  };
}

/** Answer to audio:player-token */
export type SpotifyPlayerTokenResponse =
  | { ok: true; accessToken: string; expiresAt: number }
  | { ok: false; reason: 'not_linked' | 'missing_scope' | 'failed' };

export interface Room {
  code: string;
  ownerId: string;
  topic: string;
  status: RoomStatus;
  players: Record<string, Player>;
  teams: Record<string, Team>;
  useTeams: boolean;
  roundHistory: RoundSummary[];
  audio: RoomAudio;
  activeRound?: ActiveRound;
  /** Connected observer screens (TV) — they watch and play audio but hold no seat */
  observers?: number;
}

/** UI language. German is the default; the client sends it where the server renders text. */
export type Lang = 'de' | 'en';

/**
 * A game-log event. The server sends structured events (names, counts, reasons); each client
 * renders them in its own language. Song titles only appear in flip lines, created at reveal.
 */
export type GameLogEvent =
  | { event: 'round_started'; round: number }
  | { event: 'placed'; who: string; seconds: number }
  | { event: 'challenged'; who: string }
  | { event: 'revealed'; who: string; correct: boolean }
  /** A challenger was right: `who` steals the card from `placer` */
  | { event: 'challenge_won'; who: string; placer: string }
  /** A challenger was wrong: `who` loses a coin */
  | { event: 'challenge_lost'; who: string; placer: string }
  /** Skip (−1 coin); `coins` = balance afterwards */
  | { event: 'skipped'; who: string; coins: number }
  /** Buy (−3 coins); `coins` = balance afterwards */
  | { event: 'bought'; who: string; coins: number }
  /**
   * Correct song name. `counts`: no bonus in this mode, the card counts if placed right;
   * `gained`: +1 coin; `max`: the pool was already full.
   */
  | { event: 'named'; who: string; result: 'counts' | 'gained' | 'max'; coins: number }
  | { event: 'turn_skipped'; who: string; reason: 'disconnect' | 'timeout' }
  | { event: 'kicked'; who: string }
  | { event: 'spotify_fallback'; device: string }
  /** The full song didn't start on the device (e.g. not available in the country) — new card drawn */
  | { event: 'spotify_song_replaced'; device: string };

/** Standard game-log line: an event plus a unique id. */
export type GameLogLine = GameLogEvent & { id: string };

/** Flip reveal line shown after a card is revealed. */
export interface GameLogFlipLine {
  id: string;
  title: string;
  correct: boolean;
}

export type GameLogEntry = GameLogLine | GameLogFlipLine;

export function isGameLogFlipLine(entry: GameLogEntry): entry is GameLogFlipLine {
  return !('event' in entry) && 'title' in entry;
}

export interface ActiveRound {
  config: RoundConfig;
  roundNumber: number;
  turnOrder: string[];              // ordered playerIds / teamIds
  turnIndex: number;
  timelines: Record<string, Timeline>;
  tokens: Record<string, number>;
  currentCard?: CardHidden;         // card in play this turn
  currentTurn?: CurrentTurn;
  deckRemaining: number;
  pendingSkips?: string[];          // playerIds whose NEXT turn is auto-skipped (after buying)
  /** Chronological log for late joiners / spectators (newest at end). */
  gameLog?: GameLogEntry[];
}

export interface Challenge {
  challengerId: string;
}

export interface CurrentTurn {
  activeId: string;          // playerId / teamId whose turn it is
  phase: TurnPhase;
  placedPosition?: number;
  challengeDeadline?: number; // Unix ms
  challenges: Challenge[];
  named?: boolean;   // Pro/Expert: placing player named song correctly this turn
}

// ----------------------------
// Room browser (lobby list)
// ----------------------------

export interface RoomSummary {
  code: string;
  topic: string;
  status: RoomStatus;
  playerCount: number;
  genre?: string;
  roundNumber?: number;
  leaderName?: string;
  leaderCards?: number;
  cardsToWin?: number;
}

// ----------------------------
// Socket.io event payloads
// ----------------------------

export interface ServerToClientEvents {
  /** Emitted to requesting socket with full card list for preview */
  'playlist:previewed': (data: { cards: Card[] }) => void;

  /** Emitted to creator after room:create succeeds */
  'room:created': (data: { roomCode: string; room: Room; sessionId: string }) => void;

  /** Emitted to an observer screen (TV) after room:observe succeeds */
  'room:observing': (data: { roomCode: string; room: Room }) => void;

  /**
   * Emitted to joiner after room:join succeeds. `sessionId` is the identity the server
   * bound to this socket — it differs from the handshake id when the joiner took over
   * an offline player with the same name.
   */
  'room:joined': (data: { roomCode: string; room: Room; sessionId: string }) => void;

  /** Broadcast to all room members when room state changes */
  'room:updated': (room: Room) => void;

  /** Broadcast when round is ready to start (starting cards dealt) */
  'round:started': (data: { room: Room }) => void;

  /** Broadcast at the start of each turn */
  'turn:started': (data: {
    activePlayerId: string;
    card: CardHidden;
    previewUrl: string;
    /** 30s MP3 for in-browser playback (API preview_url and/or embed-resolved). */
    streamUrl: string | null;
    playAt: number;        // Server Unix ms — start audio at this time (0 = don't play)
    /** Server Date.now() when emitted — clients schedule playAt relative to this (clock skew). */
    serverNow: number;
    timelineLength: number; // number of cards already on the active player's timeline
    /** Unix ms — auto-skip if still in place phase; null when the round has no time limit */
    turnEndsAt: number | null;
    /** Set when this turn's song plays in full on the room's Spotify device — clients stay silent */
    speaker: { deviceName: string } | null;
  }) => void;

  /** Broadcast after active player places their card */
  'turn:placed': (data: {
    position: number;
    activePlayerId: string;
    challengeEndsAt: number; // Unix ms — same instant as server challenge timer
  }) => void;

  /** Broadcast when a player challenges the placement */
  'turn:challenged': (data: { challengerId: string }) => void;

  /** Broadcast after challenge window closes — reveals card & result */
  'turn:flipped': (data: {
    card: Card;
    correct: boolean;
    activePlayerId: string;
    placedPosition: number;
    updatedTimeline: Timeline;
    timelines: Record<string, Timeline>;
    tokensUpdated: Record<string, number>;
    challengeResults: Array<{ challengerId: string; outcome: 'stole_card' | 'lost_token' }>;
    /** Time ran out (or the player dropped) — the card is only shown, at the spot it belonged */
    timedOut?: boolean;
  }) => void;

  /** Broadcast when a player correctly names the song (+1 token) */
  'turn:named': (data: { playerId: string; tokensUpdated: Record<string, number> }) => void;

  /** Broadcast when the round ends */
  'round:ended': (data: { winnerId: string | null; summary: RoundSummary }) => void;

  /** Broadcast when a player uses buy — spends 3 tokens, next turn will be skipped */
  'turn:bought': (data: { playerId: string; tokensUpdated: Record<string, number> }) => void;

  /** Broadcast when a player's turn is auto-skipped (due to buy or disconnect) */
  'turn:auto-skipped': (data: { playerId: string; reason: 'buy' | 'disconnect' | 'timeout' }) => void;

  /** Spotify Connect devices of the linked account — emitted only to the owner who asked */
  'audio:devices': (data: { devices: SpotifyDevice[] }) => void;
  /** A remembered Spotify login, sealed by the server — the browser stores it to skip the next login */
  'audio:login-saved': (data: { accountName: string; link: string }) => void;
  /** The remembered Spotify login no longer works — the browser forgets it */
  'audio:login-expired': () => void;

  /** Broadcast when the owner removes a player — that player's device returns to the entry page */
  'player:kicked': (data: { playerId: string }) => void;

  /** Error — emitted only to the socket that caused it */
  'error': (message: string) => void;
}

export interface ClientToServerEvents {
  /** Fetch a track list for a playlist URL or genre label (preview/cheat mode) */
  'playlist:preview': (data: { playlistLabel: string }) => void;

  /** Create a new room. Player identity comes from socket.handshake.auth */
  'room:create': (data: { topic: string }) => void;

  /** Join an existing room by code */
  'room:join': (data: { roomCode: string }) => void;

  /** Open an observer screen (TV) for a room: receives everything, holds no seat */
  'room:observe': (data: { roomCode: string }) => void;

  /** Leave the room for good (removes the player in lobby; marks offline mid-round) */
  'room:leave': () => void;

  /** Owner removes a player (online or offline) from the room */
  'room:kick': (data: { playerId: string }) => void;

  /** Owner starts the round */
  'round:start': (data: { playlistLabel?: string; mode: GameMode; cardsToWin?: number; turnSeconds?: number | null; tokensEnabled?: boolean }) => void;

  /** Active player places their card at position (0 = before all, n = after all) */
  'turn:place': (data: { position: number }) => void;

  /** Any non-active player challenges the current placement */
  'turn:challenge': () => void;

  /** Active player spends 1 token to skip their current card */
  'turn:skip': () => void;

  /** Active player attempts to name the song for +1 token */
  'turn:name': (data: { title: string; artist: string; year?: number }) => void;

  /** Active player spends 3 tokens to place the current card without hearing the song; their next turn is skipped */
  'turn:buy': () => void;

  /** Create a new team in the lobby */
  'team:create': (data: { name: string }) => void;

  /** Join an existing team (auto-leaves current team) */
  'team:join': (data: { teamId: string }) => void;

  /** Leave your current team */
  'team:leave': () => void;

  /** Owner ends the game session, transitioning room to game_over */
  'room:end': () => void;

  /** Owner (or whoever linked Spotify) switches between previews on every device and full songs via Spotify */
  'audio:set-mode': (data: { mode: AudioMode }) => void;

  /** Owner or Spotify linker asks for the linked account's Spotify Connect devices (answered with audio:devices) */
  'audio:list-devices': () => void;

  /** Owner or Spotify linker picks the Spotify Connect device that plays the songs */
  'audio:select-device': (data: { deviceId: string }) => void;

  /** Owner or Spotify linker unlinks the Spotify account; audio falls back to previews */
  'audio:unlink': () => void;

  /**
   * TV screen asks for a short-lived Spotify access token to play in the browser (Web Playback SDK).
   * Observer sockets only; answered through the ack.
   */
  'audio:player-token': (ack: (res: SpotifyPlayerTokenResponse) => void) => void;

  /** TV screen's in-browser Spotify player is ready — becomes the room's device unless another was picked */
  'audio:tv-ready': (data: { deviceId: string; deviceName: string }) => void;
  /** Diagnostics from the browser (playback problems, TV player, reconnects) for the server log */
  'debug:log': (data: { area: string; message: string }) => void;

  /** A player links their remembered Spotify login (from audio:login-saved) to the room */
  'audio:restore-login': (data: { link: string }) => void;
}

// ----------------------------
// Socket auth (handshake)
// ----------------------------

export interface SocketAuth {
  sessionId: string;     // UUID, generated client-side
  displayName: string;   // shown to other players; identifies the player within a room
}

/** GET /api/spotify/tracks/:trackId/embed-preview */
export interface EmbedPreviewResponse {
  streamUrl: string | null;
}
