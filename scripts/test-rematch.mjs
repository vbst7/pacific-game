/**
 * Emulator test for src/logic/rematch.js
 * Run with:  node scripts/test-rematch.mjs   (Firestore emulator must be on :8080)
 */
import { initializeApp } from 'firebase/app';
import {
  getFirestore, connectFirestoreEmulator, doc, setDoc, getDoc, deleteDoc
} from 'firebase/firestore';
import { readFile } from 'node:fs/promises';
import { tryStartRematch, toggleRematchVote, clearRematchVote } from '../src/logic/rematch.js';

const app = initializeApp({ projectId: 'demo-rematch-test' });
const db = getFirestore(app);
connectFirestoreEmulator(db, '127.0.0.1', 8080);

const cardsData = JSON.parse(await readFile(new URL('../src/cards.json', import.meta.url)));

const LOBBY = 'TESTRM1';
const lobbyRef = doc(db, 'lobbies', LOBBY);
const pRef = (id) => doc(db, `lobbies/${LOBBY}/players`, id);

const seedFinishedLobby = async (votes = []) => {
  await setDoc(lobbyRef, {
    status: 'finished', phase: 'finished', turn: 10, hostId: 'alice',
    playedCards: [], deck: [], logs: ['old log'], rematchVotes: votes, createdAt: Date.now()
  });
  await setDoc(pRef('alice'), {
    name: 'Alice', color: '#afc792', isSpectator: false, money: 55,
    mat: { Japan: { fish: 3, hotel: 0, boat: 0, factory: 0, balloon: 0 } },
    hand: [], interaction: null, turnLogs: ['old'],
    nextTurnCards: [{ name: 'Stale' }], setAside: [{ name: 'Stale' }],
    needsDraw: 2, bonusCounter: { x: 1 }
  });
  await setDoc(pRef('bob'), {
    name: 'Bob', color: '#92b0b9', isSpectator: false, money: 42,
    mat: { California: { fish: 0, hotel: 2, boat: 0, factory: 0, balloon: 0 } },
    hand: [], interaction: null, turnLogs: [], nextTurnCards: [], setAside: [],
    needsDraw: 0, bonusCounter: {}
  });
  await setDoc(pRef('carol'), {
    name: 'Carol', color: '#b69a74', isSpectator: false, money: 10,
    mat: {}, hand: [], interaction: null, turnLogs: [], nextTurnCards: [],
    setAside: [], needsDraw: 0, bonusCounter: {}
  });
  await setDoc(pRef('spect'), { name: 'Spect', color: '#f1f5f1', isSpectator: true });
};

const wipe = async () => {
  for (const id of ['alice', 'bob', 'carol', 'spect']) {
    try { await deleteDoc(pRef(id)); } catch { /* best effort */ }
  }
  try { await deleteDoc(lobbyRef); } catch (e) { console.warn('(lobby cleanup skipped:', e.code + ')'); }
};

let failures = 0;
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + extra}`);
  if (!cond) failures++;
};

try {
  // ---- Case 1: not everyone voted -> no rematch
  await seedFinishedLobby([]);
  await toggleRematchVote(db, LOBBY, 'alice', true);
  let ok = await tryStartRematch(db, LOBBY, cardsData);
  let lobby = (await getDoc(lobbyRef)).data();
  check('Case1: aborts when not everyone voted', ok === false && lobby.status === 'finished');

  // ---- Case 2: everyone votes -> rematch starts
  await toggleRematchVote(db, LOBBY, 'bob', true);
  await toggleRematchVote(db, LOBBY, 'carol', true);
  ok = await tryStartRematch(db, LOBBY, cardsData);
  lobby = (await getDoc(lobbyRef)).data();
  check('Case2: rematch triggered', ok === true && lobby.status === 'in-progress');
  check('Case2: phase reset to hand-selection', lobby.phase === 'hand-selection');
  check('Case2: turn reset to 1', lobby.turn === 1);
  check('Case2: votes cleared', (lobby.rematchVotes || []).length === 0);
  check('Case2: logs reset', lobby.logs.length === 1 && lobby.logs[0].includes('Starting Turn 1'));
  check('Case2: deck replenished',
    Array.isArray(lobby.deck) && lobby.deck.length === cardsData.length - 30,
    `deck=${lobby.deck?.length} expected=${cardsData.length - 30}`);
  const alice = (await getDoc(pRef('alice'))).data();
  const spec = (await getDoc(pRef('spect'))).data();
  check('Case2: alice dealt 10 cards', alice.hand?.length === 10, `hand=${alice.hand?.length}`);
  check('Case2: alice money reset', alice.money === 0);
  check('Case2: alice mat reset', alice.mat.Japan.fish === 0 && alice.mat.Peru !== undefined);
  check('Case2: alice stale fields cleared',
    alice.nextTurnCards.length === 0 && alice.setAside.length === 0 &&
    alice.needsDraw === 0 && !alice.bonusCounter?.x && alice.turnLogs.length === 0);
  check('Case2: spectator untouched (no hand dealt)', !spec.hand);

  // ---- Case 3: concurrent triggers — exactly one wins
  await seedFinishedLobby(['alice', 'bob', 'carol']);
  const results = await Promise.all([
    tryStartRematch(db, LOBBY, cardsData),
    tryStartRematch(db, LOBBY, cardsData),
    tryStartRematch(db, LOBBY, cardsData)
  ]);
  lobby = (await getDoc(lobbyRef)).data();
  check('Case3: exactly one concurrent trigger wins',
    results.filter(r => r === true).length === 1 && lobby.status === 'in-progress');

  // ---- Case 4: stale vote from a player who exited
  await seedFinishedLobby(['alice', 'bob', 'carol', 'ghost']);
  ok = await tryStartRematch(db, LOBBY, cardsData);
  lobby = (await getDoc(lobbyRef)).data();
  check('Case4: stale vote aborts + cleans vote list',
    ok === false && lobby.status === 'finished' &&
    lobby.rematchVotes.length === 3 && !lobby.rematchVotes.includes('ghost'));
  ok = await tryStartRematch(db, LOBBY, cardsData);
  lobby = (await getDoc(lobbyRef)).data();
  check('Case4b: rematch proceeds after cleanup', ok === true && lobby.status === 'in-progress');

  // ---- Case 5: player exit clears their vote
  await seedFinishedLobby(['alice', 'bob']);
  await clearRematchVote(db, LOBBY, 'bob');
  lobby = (await getDoc(lobbyRef)).data();
  check('Case5: exit clears vote', lobby.rematchVotes.length === 1 && lobby.rematchVotes[0] === 'alice');
  ok = await tryStartRematch(db, LOBBY, cardsData);
  check('Case5: no rematch without full votes', ok === false);

  // ---- Case 6: fewer than 2 players -> no solo rematch
  await seedFinishedLobby(['alice']);
  await deleteDoc(pRef('bob'));
  await deleteDoc(pRef('carol'));
  ok = await tryStartRematch(db, LOBBY, cardsData);
  lobby = (await getDoc(lobbyRef)).data();
  check('Case6: no solo rematch', ok === false && lobby.status === 'finished');

  // ---- Case 7: game not finished -> no-op
  await seedFinishedLobby(['alice', 'bob', 'carol']);
  await setDoc(lobbyRef, { status: 'in-progress' }, { merge: true });
  ok = await tryStartRematch(db, LOBBY, cardsData);
  check('Case7: no rematch while in-progress', ok === false);

  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error('TEST RUNNER ERROR:', e);
  process.exitCode = 1;
} finally {
  await wipe();
}
