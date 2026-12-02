/**
 * One round of the hand game, against this conversation's ledger.
 *
 *   node scripts/play.mjs new            hide the coin (writes per-session secret)
 *   node scripts/play.mjs judge left     settle the round and append the trend
 */
import { openLedger } from '../src/ledger/store.js';
import { buildProgram } from '../src/view.js';
import { createHash, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const S = process.env.DSH_SESSION_ID;
if (!S || !S.trim()) {
  console.error('DSH_SESSION_ID missing');
  process.exit(2);
}

const mode = process.argv[2] || 'status';
if (mode !== 'new' && mode !== 'judge' && mode !== 'status') {
  console.error('usage: node scripts/play.mjs <new|judge <left|right>|status>');
  process.exit(2);
}

let guess;
if (mode === 'judge') {
  guess = process.argv[3];
  if (guess !== 'left' && guess !== 'right') {
    console.error('invalid guess: expected "left" or "right"');
    process.exit(2);
  }
}

const HOME = process.env.DSH_HOME && process.env.DSH_HOME.trim()
  ? process.env.DSH_HOME.trim()
  : join(homedir(), '.dsh');
const dir = join(HOME, 'storages', 'immersive-companion');
mkdirSync(dir, { recursive: true });

const sessionKey = createHash('sha256').update(S).digest('hex').slice(0, 16);
const secretPath = join(dir, `secret-${sessionKey}.json`);
const ledger = openLedger(join(dir, 'ledger.db'));

function seedIfEmpty() {
  const snap = ledger.snapshot(S);
  if (Object.keys(snap.assets).length > 0) return snap;
  ledger.apply({ sessionId: S, opId: 'seed-record', op: 'set', key: 'record', type: 'record', label: '猜拳战绩', value: { 你赢: 0, 我赢: 0 }, tone: 'info' });
  ledger.apply({ sessionId: S, opId: 'seed-rounds', op: 'set', key: 'rounds', type: 'number', label: '已玩局数', value: 0, max: 20, tone: 'purple' });
  ledger.apply({ sessionId: S, opId: 'seed-you', op: 'set', key: 'youWin', type: 'series', label: '你的累计胜场', value: [0], tone: 'success' });
  ledger.apply({ sessionId: S, opId: 'seed-me', op: 'set', key: 'meWin', type: 'series', label: '我的累计胜场', value: [0], tone: 'pink' });
  return ledger.snapshot(S);
}

function writeSecretAtomic(path, payload) {
  const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, path);
}

function main() {
  if (mode === 'new') {
    const snap = seedIfEmpty();
    const hand = randomInt(0, 2) === 0 ? 'left' : 'right';
    const round = (snap.assets.rounds?.value ?? 0) + 1;
    writeSecretAtomic(secretPath, { sessionId: S, hand, round, at: new Date().toISOString() });
    console.log(JSON.stringify({ round, hidden: true, record: snap.assets.record.value, revision: snap.revision }));
    return;
  }

  if (mode === 'judge') {
    if (!existsSync(secretPath)) {
      console.error('no active round for this session; run "new" first');
      process.exitCode = 1;
      return;
    }
    let secret;
    try {
      secret = JSON.parse(readFileSync(secretPath, 'utf8'));
    } catch (err) {
      console.error('failed to read round secret:', err.message);
      process.exitCode = 1;
      return;
    }
    if (
      !secret ||
      typeof secret !== 'object' ||
      secret.sessionId !== S ||
      (secret.hand !== 'left' && secret.hand !== 'right') ||
      !Number.isInteger(secret.round) ||
      secret.round < 1
    ) {
      console.error('invalid or cross-session secret state');
      process.exitCode = 1;
      return;
    }

    const hit = guess === secret.hand;
    const currentSnap = seedIfEmpty();
    const rec = currentSnap.assets.record && currentSnap.assets.record.value;
    const fields = rec && typeof rec === 'object' ? Object.keys(rec) : [];
    const youField = fields.indexOf('你赢') >= 0 ? '你赢' : fields[0] || '你赢';
    const meField = fields.indexOf('我赢') >= 0 ? '我赢' : fields[1] || '我赢';
    const field = hit ? youField : meField;
    const r = ledger.apply({
      sessionId: S,
      opId: 'r' + secret.round + '-a',
      op: 'incField',
      key: 'record',
      field,
      value: 1,
      note: '第 ' + secret.round + ' 局：你猜' + (guess === 'left' ? '左' : '右'),
    });
    ledger.apply({ sessionId: S, opId: 'r' + secret.round + '-b', op: 'inc', key: 'rounds', value: 1 });
    ledger.apply({ sessionId: S, opId: 'r' + secret.round + '-c', op: 'append', key: 'youWin', value: r.assets.record.value[youField] });
    ledger.apply({ sessionId: S, opId: 'r' + secret.round + '-d', op: 'append', key: 'meWin', value: r.assets.record.value[meField] });
    unlinkSync(secretPath);
    const snap = ledger.snapshot(S);
    console.log(JSON.stringify({ round: secret.round, mine: secret.hand, yours: guess, hit, record: snap.assets.record.value, rounds: snap.assets.rounds.value, revision: snap.revision }));
    return;
  }

  const snap = seedIfEmpty();
  console.log(buildProgram(snap));
}

try {
  main();
} finally {
  ledger.close();
}
