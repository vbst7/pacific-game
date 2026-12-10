import {
  doc,
  getDocs,
  collection,
  runTransaction,
  updateDoc,
  arrayUnion,
  arrayRemove
} from 'firebase/firestore';

/**
 * Rematch system
 * --------------
 * Votes are stored on the lobby document as `rematchVotes`: an array of player
 * UUIDs who have opted in. The button shows "Rematch? (n/p)" / "Rematch! (n/p)"
 * where n = current yes-voters and p = players in the lobby (spectators excluded).
 * When every player has voted, any connected client may trigger
 * `tryStartRematch`, which atomically (via a Firestore transaction) re-deals a
 * brand-new game into the same lobby.
 */

const typeOrder = ['Transit', 'Business', 'Industry', 'Tourism', 'Nature', 'Special'];

const emptyMat = () => ({
  Japan: { fish: 0, hotel: 0, boat: 0, factory: 0, balloon: 0 },
  California: { fish: 0, hotel: 0, boat: 0, factory: 0, balloon: 0 },
  Peru: { fish: 0, hotel: 0, boat: 0, factory: 0, balloon: 0 },
  Polynesia: { fish: 0, hotel: 0, boat: 0, factory: 0, balloon: 0 },
  CoralSea: { fish: 0, hotel: 0, boat: 0, factory: 0, balloon: 0 }
});

// Mirrors handleStartGame in GameView.vue: instanceIds are assigned before shuffling.
const buildShuffledDeck = (cardsData) => {
  const deck = [...cardsData].map((card, i) => ({
    ...card,
    instanceId: `${card.name}-${i}-${Math.random().toString(36).substring(2, 7)}`
  }));
  // Fisher-Yates shuffle
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
};

// Mirrors the hand sorting used in handleStartGame / sortByType.
const compareCards = (a, b) => {
  const typeA = a.types?.[0] || 'Special';
  const typeB = b.types?.[0] || 'Special';
  const idxA = typeOrder.indexOf(typeA);
  const idxB = typeOrder.indexOf(typeB);
  if (idxA !== idxB) return idxA - idxB;
  return a.name.localeCompare(b.name);
};

/** Adds or removes a player's rematch vote on the lobby document (atomic). */
export const toggleRematchVote = async (db, lobbyId, playerId, wantsRematch) => {
  await updateDoc(doc(db, 'lobbies', lobbyId), {
    rematchVotes: wantsRematch ? arrayUnion(playerId) : arrayRemove(playerId)
  });
};

/**
 * Best-effort removal of a player's rematch vote (used when a player exits or
 * resigns so they are removed from "p" and can no longer count as a yes-vote).
 * Safe to call when the lobby was already deleted.
 */
export const clearRematchVote = async (db, lobbyId, playerId) => {
  try {
    await updateDoc(doc(db, 'lobbies', lobbyId), {
      rematchVotes: arrayRemove(playerId)
    });
  } catch (e) {
    // The lobby may already be gone; nothing to clean up.
  }
};

/**
 * Attempts to start a rematch. Call this whenever the lobby might be ready
 * (e.g. from a watcher); it is safe to call concurrently from multiple clients.
 *
 * Returns true if this call performed the rematch, false if it aborted
 * (game not finished, missing votes, fewer than 2 players, stale votes, ...).
 *
 * A Firestore transaction guarantees that exactly one concurrent caller wins:
 * the loser re-reads the lobby, sees status 'in-progress' and does nothing.
 */
export const tryStartRematch = async (db, lobbyId, cardsData) => {
  const lobbyRef = doc(db, 'lobbies', lobbyId);

  // Collections cannot be queried inside a transaction, so snapshot the
  // candidate player IDs first. Every candidate is re-read (and re-validated)
  // inside the transaction below.
  const playersSnap = await getDocs(collection(db, `lobbies/${lobbyId}/players`));
  const candidateIds = playersSnap.docs.map(d => d.id);

  return runTransaction(db, async (tx) => {
    // ---- Reads (all reads must happen before all writes) ----
    const lobbySnap = await tx.get(lobbyRef);
    if (!lobbySnap.exists()) return false;
    const lobby = lobbySnap.data();
    if (lobby.status !== 'finished') return false;

    const votes = lobby.rematchVotes || [];
    const voteSet = new Set(votes);

    const playerSnaps = await Promise.all(
      candidateIds.map(id => tx.get(doc(db, `lobbies/${lobbyId}/players`, id)))
    );
    const realPlayers = playerSnaps
      .filter(s => s.exists() && !s.data().isSpectator)
      .map(s => ({ id: s.id, ...s.data() }));

    if (realPlayers.length < 2) return false;

    const realIds = new Set(realPlayers.map(p => p.id));

    // Every remaining player must have voted yes.
    const everyoneVoted = [...realIds].every(id => voteSet.has(id));
    if (!everyoneVoted) return false;

    // If someone left after voting, their stale vote would keep the counts
    // looking "complete". Clean it up and abort; the next evaluation will
    // proceed with the corrected vote list.
    const hasStaleVotes = votes.some(id => !realIds.has(id));
    if (hasStaleVotes) {
      tx.update(lobbyRef, { rematchVotes: votes.filter(id => realIds.has(id)) });
      return false;
    }

    // ---- Writes: build a fresh game (mirrors handleStartGame) ----
    const deck = buildShuffledDeck(cardsData);
    let cardIndex = 0;
    const isSetup = realPlayers.length <= 2;

    for (const player of realPlayers) {
      const hand = deck.slice(cardIndex, cardIndex + 10).sort(compareCards);
      cardIndex += 10;

      tx.update(doc(db, `lobbies/${lobbyId}/players`, player.id), {
        hand,
        mat: emptyMat(),
        money: 0,
        selectedCardId: null,
        confirmedPlay: false,
        selectedPlayedCardId: null,
        secondPlayedCardId: null,
        confirmedPlayedCard: false,
        interaction: isSetup
          ? { type: 'setup-hotel', instruction: 'Setup: Place your starting Hotel' }
          : null,
        turnLogs: [],
        nextTurnCards: [],
        setAside: [],
        needsDraw: 0,
        bonusCounter: {},
        runAreas: [],
        skipAreaRun: null,
        skipFishMovement: null,
        preCardSnapshot: null,
        isReady: false
      });
    }

    tx.update(lobbyRef, {
      status: 'in-progress',
      phase: isSetup ? 'setup' : 'hand-selection',
      turn: 1,
      deck: deck.slice(cardIndex),
      playedCards: [],
      rematchVotes: [],
      logs: [isSetup ? '<b>Starting Setup Phase</b>' : '<b>Starting Turn 1</b>']
    });

    return true;
  });
};

