import { existsSync, mkdtempSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { HANDOFF_VERSION, MAX_AGE_MS, takeHandoff, writeHandoff, type Handoff } from './handoff';
import { createRoom } from '../game/engine';

function handoff(savedAt = Date.now()): Handoff {
  return {
    version: HANDOFF_VERSION,
    savedAt,
    rooms: [createRoom('owner', 'Alice', 'Test')],
    runtime: {},
    years: [['song|artist', 1978]],
  };
}

describe('restart handoff file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
  const file = join(dir, 'handoff.json');

  it('round-trips the rooms and deletes the file after reading', () => {
    const saved = handoff();
    writeHandoff(file, saved);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(takeHandoff(file)).toEqual(saved);
    expect(existsSync(file)).toBe(false);
    expect(takeHandoff(file)).toBeNull();
  });

  it('ignores a stale file (crash leftover), another version or garbage — and still deletes it', () => {
    writeHandoff(file, handoff(Date.now() - MAX_AGE_MS - 1));
    expect(takeHandoff(file)).toBeNull();
    expect(existsSync(file)).toBe(false);

    writeHandoff(file, { ...handoff(), version: HANDOFF_VERSION + 1 });
    expect(takeHandoff(file)).toBeNull();

    writeFileSync(file, '{not json');
    expect(takeHandoff(file)).toBeNull();
    expect(existsSync(file)).toBe(false);
  });
});
