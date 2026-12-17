import type { Card } from '../../../shared/types';
import { cleanTrackTitle } from './labels';

/*
 * Original release years from MusicBrainz.
 *
 * Spotify dates a track by the album it sits on, so an old song on a later compilation or
 * re-release shows that later year ("Rama Lama Ding Dong" 1978 → 2013 on Spotify). MusicBrainz
 * keeps the first release date per recording. We take the earliest date among recordings with
 * the same title and artist, and only ever move a card's year *back* (never later).
 *
 * MusicBrainz allows about one request per second per client and wants a contact in the
 * User-Agent, so lookups run one at a time through a queue and every result is cached in memory.
 */

const SEARCH_URL = 'https://musicbrainz.org/ws/2/recording';
/** MusicBrainz' rate limit is 1 request/s — it still throttles at that pace, so stay under it */
const MIN_INTERVAL_MS = 1500;
/** After a 503 (throttled), wait this long before trying again; doubles each time */
const THROTTLE_BACKOFF_MS = 3000;
/** Then give up for now — the caller may ask again later (failures aren't cached) */
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 8000;
const MIN_SCORE = 90;
const CACHE_LIMIT = 20_000;
/** Years before this are data errors, not songs */
const EARLIEST_PLAUSIBLE_YEAR = 1900;

type FetchFn = typeof fetch;
/** A year, null = MusicBrainz doesn't know the song, undefined = couldn't ask (throttled, offline) */
export type YearResult = number | null | undefined;
type Sleep = (ms: number) => Promise<void>;

interface RecordingSearch {
  recordings?: Array<{
    score?: number;
    title?: string;
    'first-release-date'?: string;
    'artist-credit'?: Array<{ name?: string; artist?: { name?: string } }>;
  }>;
}

function norm(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** First artist of a card ("A, B" → "A") */
function firstArtist(artist: string): string {
  return (artist.split(',')[0] ?? '').trim();
}

function cacheKey(title: string, artist: string): string {
  return `${norm(cleanTrackTitle(title))}|${norm(firstArtist(artist))}`;
}

/** Earliest first-release year among recordings that are this song by this artist. */
export function earliestYear(body: RecordingSearch, title: string, artist: string): number | null {
  const wantedTitle = norm(cleanTrackTitle(title));
  const wantedArtist = norm(firstArtist(artist));
  if (!wantedTitle || !wantedArtist) return null;
  let earliest: number | null = null;
  for (const r of body.recordings ?? []) {
    if ((r.score ?? 0) < MIN_SCORE || !r.title) continue;
    if (norm(cleanTrackTitle(r.title)) !== wantedTitle) continue;
    const credits = (r['artist-credit'] ?? []).flatMap(c => [c.name ?? '', c.artist?.name ?? '']).map(norm);
    const credited = norm(credits.join(''));
    const sameArtist =
      credits.some(c => c === wantedArtist) ||
      credited.includes(wantedArtist) ||
      (credited.length >= 3 && wantedArtist.includes(credited));
    if (!sameArtist) continue;
    const year = parseInt(r['first-release-date']?.slice(0, 4) ?? '', 10);
    if (Number.isNaN(year) || year < EARLIEST_PLAUSIBLE_YEAR) continue;
    if (earliest === null || year < earliest) earliest = year;
  }
  return earliest;
}

interface Job {
  title: string;
  artist: string;
  key: string;
  urgent: boolean;
  resolve: (year: YearResult) => void;
}

export class OriginalYears {
  /** key → original year (null = MusicBrainz doesn't know the song) */
  private readonly cache = new Map<string, number | null>();
  private readonly inFlight = new Map<string, Promise<YearResult>>();
  private readonly urgent: Job[] = [];
  private readonly later: Job[] = [];
  private running = false;
  private lastRequestAt = 0;

  constructor(
    private readonly userAgent: string,
    private readonly fetchFn: FetchFn = fetch,
    private readonly sleep: Sleep = ms => new Promise(r => setTimeout(r, ms)),
    private readonly enabled = true,
  ) {}

  /** Cached year without asking MusicBrainz; undefined when not looked up yet. */
  known(card: Pick<Card, 'title' | 'artist'>): number | null | undefined {
    return this.cache.get(cacheKey(card.title, card.artist));
  }

  /**
   * Original year of the song: null when MusicBrainz doesn't know it, undefined when it
   * couldn't be asked right now. `urgent` lookups jump the queue (card in play, starting cards).
   */
  lookup(card: Pick<Card, 'title' | 'artist'>, urgent = false): Promise<YearResult> {
    if (!this.enabled) return Promise.resolve(null);
    const key = cacheKey(card.title, card.artist);
    if (this.cache.has(key)) return Promise.resolve(this.cache.get(key)!);
    const pending = this.inFlight.get(key);
    if (pending) {
      if (urgent) this.promote(key);
      return pending;
    }
    const promise = new Promise<YearResult>(resolve => {
      (urgent ? this.urgent : this.later).push({ title: card.title, artist: card.artist, key, urgent, resolve });
    });
    this.inFlight.set(key, promise);
    void this.drain();
    return promise;
  }

  /** Cached years, for a restart handoff */
  exportCache(): Array<[string, number | null]> {
    return [...this.cache.entries()];
  }

  importCache(entries: Array<[string, number | null]>): void {
    for (const [key, year] of entries.slice(-CACHE_LIMIT)) {
      if (typeof key === 'string' && (year === null || typeof year === 'number')) this.cache.set(key, year);
    }
  }

  /** Queue songs in the background so a later deck finds them cached (lobby preview). */
  warm(cards: Array<Pick<Card, 'title' | 'artist'>>): void {
    for (const card of cards) void this.lookup(card);
  }

  /** The card with its year moved back to the original, if MusicBrainz knows an earlier one. */
  static corrected<C extends Card>(card: C, original: number | null): C {
    return original !== null && original < card.releaseYear ? { ...card, releaseYear: original } : card;
  }

  private promote(key: string): void {
    const i = this.later.findIndex(j => j.key === key);
    if (i >= 0) this.urgent.push(...this.later.splice(i, 1));
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const job = this.urgent.shift() ?? this.later.shift();
        if (!job) return;
        const year = await this.fetchYear(job);
        if (year !== undefined) {
          if (this.cache.size >= CACHE_LIMIT) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) this.cache.delete(oldest);
          }
          this.cache.set(job.key, year);
        }
        this.inFlight.delete(job.key);
        job.resolve(year);
      }
    } finally {
      this.running = false;
    }
  }

  /** undefined = couldn't ask (don't cache, a later lookup tries again) */
  private async fetchYear(job: Job): Promise<YearResult> {
    const title = cleanTrackTitle(job.title).replace(/"/g, '');
    const artist = firstArtist(job.artist).replace(/"/g, '');
    const params = new URLSearchParams({
      query: `recording:"${title}" AND artist:"${artist}"`,
      fmt: 'json',
      limit: '50',
    });
    const started = Date.now();
    const what = `"${title}" – ${artist}`;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const wait = this.lastRequestAt + MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await this.sleep(wait);
      this.lastRequestAt = Date.now();
      try {
        const res = await this.fetchFn(`${SEARCH_URL}?${params}`, {
          headers: { 'User-Agent': this.userAgent, Accept: 'application/json' },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (res.status === 503 || res.status === 429) {
          console.warn(`[MusicBrainz] ${what}: throttled (${res.status}), attempt ${attempt}/${MAX_ATTEMPTS}`);
          await this.sleep(THROTTLE_BACKOFF_MS * 2 ** (attempt - 1));
          continue;
        }
        if (!res.ok) {
          console.warn(`[MusicBrainz] ${what}: HTTP ${res.status} — no year`);
          return undefined;
        }
        const body = (await res.json()) as RecordingSearch;
        const year = earliestYear(body, job.title, job.artist);
        console.log(
          `[MusicBrainz] ${what}: ${year ?? 'no match'} (${body.recordings?.length ?? 0} recordings, ${Date.now() - started}ms${job.urgent ? ', urgent' : ''})`,
        );
        return year;
      } catch (err) {
        console.warn(`[MusicBrainz] ${what}: ${err instanceof Error ? err.message : err} — no year`);
        return undefined;
      }
    }
    console.warn(`[MusicBrainz] ${what}: still throttled after ${MAX_ATTEMPTS} attempts — will retry later`);
    return undefined;
  }
}

export function createOriginalYears(): OriginalYears {
  const contact = process.env.MUSICBRAINZ_CONTACT?.trim();
  const userAgent = `HitsterOnline/1.0${contact ? ` ( ${contact} )` : ''}`;
  return new OriginalYears(userAgent, fetch, undefined, process.env.TEST_MODE !== 'true');
}
