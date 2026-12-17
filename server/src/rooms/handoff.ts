import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import type { Card, Challenge, Room } from '../../../shared/types';

/*
 * Restart handoff: rooms survive a server update.
 *
 * Rooms live in memory only (no database). On SIGTERM (docker compose up / stop) the server
 * writes everything a running game needs into one file; the next server reads it on start,
 * deletes it right away and picks up every room where it was. Players' browsers reconnect by
 * themselves and rejoin their seats. The file is not storage — it only bridges the few seconds
 * between the old and the new process, and a stale one (older than MAX_AGE_MS) is ignored.
 * Spotify logins are in it only sealed (AES-GCM, the same blob a browser keeps).
 */

export const HANDOFF_VERSION = 1;
/** Ignore a file older than this — that's a crash leftover, not a restart */
export const MAX_AGE_MS = 10 * 60 * 1000;

export interface RoomRuntime {
  deck: Card[];
  pendingCard: Card | null;
  challenges: Challenge[];
  /** Place-phase end (Unix ms), null = no limit */
  turnDeadline: number | null;
  /** Device playing this turn's full song (null = previews) */
  speaker: { deviceName: string } | null;
  /** The player/team whose turn waits for them to come back online */
  waitingFor: string | null;
  songReplacements: number;
  tvDevice: string | null;
  /** Sealed Spotify login linked to the room */
  spotifyLink: string | null;
}

export interface Handoff {
  version: number;
  savedAt: number;
  rooms: Room[];
  runtime: Record<string, RoomRuntime>;
  /** MusicBrainz year cache (song key → year or null) */
  years: Array<[string, number | null]>;
}

/** Write atomically (temp file + rename), readable by the server user only. */
export function writeHandoff(path: string, handoff: Handoff): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(handoff), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/**
 * Read and delete the handoff file. Returns null when there is none, it is stale, from another
 * version, or unreadable — the server then starts empty as before.
 */
export function takeHandoff(path: string, now = Date.now()): Handoff | null {
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } finally {
    try { unlinkSync(path); } catch { /* already gone */ }
  }
  try {
    const handoff = JSON.parse(raw) as Partial<Handoff>;
    if (handoff.version !== HANDOFF_VERSION || typeof handoff.savedAt !== 'number') return null;
    if (now - handoff.savedAt > MAX_AGE_MS || !Array.isArray(handoff.rooms)) return null;
    return {
      version: HANDOFF_VERSION,
      savedAt: handoff.savedAt,
      rooms: handoff.rooms,
      runtime: handoff.runtime ?? {},
      years: handoff.years ?? [],
    };
  } catch {
    return null;
  }
}
