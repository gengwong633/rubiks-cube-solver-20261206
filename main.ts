// ---------------------------------------------------------------------------
// A two-phase (Kociemba) solver for 3x3x3 cubes, written from scratch.
//
// Entry point: node main.ts
//   reads  /input/<id>/cube.txt   (or $MAKEFUN_INPUT_DIR/<id>/cube.txt)
//   writes /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR/<id>/solution.txt)
// One run answers a whole set (10 cubes) inside one 60 s wall budget.
// Deterministic: the search is bounded by node counts, never by the clock;
// no Date, no Math.random, no environment reads affect the answers.
// No dependencies, no network, no file reads outside /input.
// ---------------------------------------------------------------------------

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FACES = 'URFDLB';
export const MOVE_NAMES = [];
for (let f = 0; f < 6; f++) for (const s of ['', '2', "'"]) MOVE_NAMES.push(FACES[f] + s);

// Search nodes spent per cube (phase 1 + phase 2 together). The first solution
// is normally found within a few thousand nodes; the rest of the budget buys
// shorter solutions. Calibrated so 10 cubes stay well inside the 60 s wall:
// 20M nodes took 8.3 s on the practice set (avg 19.6 steps, kit 658,015,
// verified 2026-12-02). 60M was tried for the 29 Nov round and timed out on
// the 1-core grading machine (60 s wall), so this round reverts to 20M.
export const NODES_PER_CUBE = 20000000;
// Nodes a single phase-2 attempt (one phase-1 path, one depth) may spend.
// Without this, one unpromising path's deep phase-2 tree can eat the whole
// budget before other phase-1 paths are even tried.
export const PHASE2_CAP = Infinity;
// Hard cap on the length of a solution we will accept.
const MAX_LENGTH = 22;

// --- cube model ------------------------------------------------------------
// Corners URF UFL ULB UBR DFR DLF DBL DRB (0..7); edges UR UF UL UB DR DF DL
// DB FR FL BL BR (0..11). A move is face*3 + power (0 quarter, 1 half,
// 2 counter-quarter), 18 moves in all. A cube is {cp, co, ep, eo}.
// The six face turns below are Kociemba's standard tables: newCp[i] is the
// corner now at position i, taken from old position cpMove[i], with its
// orientation shifted by coMove[i] (and likewise for the edges).
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

export function newCube() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

// Applies the basic face turn b after the cube's current state (c = c * b).
export function applyBasic(c, b) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const from = b.cp[i];
    cp[i] = c.cp[from];
    co[i] = (c.co[from] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const from = b.ep[i];
    ep[i] = c.ep[from];
    eo[i] = (c.eo[from] + b.eo[i]) % 2;
  }
  c.cp = cp;
  c.co = co;
  c.ep = ep;
  c.eo = eo;
  return c;
}

export function turn(c, m) {
  const b = BASIC[(m / 3) | 0];
  for (let k = 0; k <= m % 3; k++) applyBasic(c, b);
  return c;
}

export function applyMoves(c, moves) {
  for (const m of moves) turn(c, m);
  return c;
}

export function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// --- facelets --------------------------------------------------------------
// Kociemba's facelet string: faces U, R, F, D, L, B, nine facelets each, read
// row by row as the face is seen from outside, U up for R, F, L and B, F at
// the bottom of U's picture and F at the top of D's. The solved cube is
// UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB.
const fl = (face, n) => 9 * FACES.indexOf(face) + n - 1;
export const CORNER_FACELET = [
  [fl('U', 9), fl('R', 1), fl('F', 3)], [fl('U', 7), fl('F', 1), fl('L', 3)],
  [fl('U', 1), fl('L', 1), fl('B', 3)], [fl('U', 3), fl('B', 1), fl('R', 3)],
  [fl('D', 3), fl('F', 9), fl('R', 7)], [fl('D', 1), fl('L', 9), fl('F', 7)],
  [fl('D', 7), fl('B', 9), fl('L', 7)], [fl('D', 9), fl('R', 9), fl('B', 7)],
];
export const EDGE_FACELET = [
  [fl('U', 6), fl('R', 2)], [fl('U', 8), fl('F', 2)], [fl('U', 4), fl('L', 2)], [fl('U', 2), fl('B', 2)],
  [fl('D', 6), fl('R', 8)], [fl('D', 2), fl('F', 8)], [fl('D', 4), fl('L', 8)], [fl('D', 8), fl('B', 8)],
  [fl('F', 6), fl('R', 4)], [fl('F', 4), fl('L', 6)], [fl('B', 6), fl('L', 4)], [fl('B', 4), fl('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

export function cubeFromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = newCube();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex(
      (cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2,
    );
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  if (cubeToFacelets(c) !== s) return null;
  return c;
}

export function cubeToFacelets(c) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++)
    for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
  for (let i = 0; i < 12; i++)
    for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
  return out.join('');
}

// --- coordinates -----------------------------------------------------------
// Phase 1: corner twist (3^7 = 2187), edge flip (2^11 = 2048) and the slice
// (which 4 of the 12 edge slots hold the E-slice edges FR, FL, BL, BR:
// C(12,4) = 495). Phase 2: the permutation of corners URF..DLF (20160), of
// edges UR..DF (20160, only reachable while the six sit in the eight U/D
// slots), of edges UR..UL (1320) and UB..DF (1320), plus corner parity.
// A permutation coordinate is a combination index (which slots hold the
// cubies) times a factorial (their order) plus a Lehmer-style permutation
// index; FRtoBR additionally carries the permutation of the four E edges
// (495 * 24 = 11880).

function cnk(n, k) {
  if (n < k) return 0;
  if (k > n / 2) k = n - k;
  let s = 1;
  for (let i = n, j = 1; i !== n - k; i--, j++) {
    s *= i;
    s /= j;
  }
  return s;
}

// Binomial coefficients for n, k <= 12, computed once (permGet/permSet call
// cnk in tight loops while the move tables are built).
const CNK = Array.from({ length: 13 }, (_, n) => Array.from({ length: 13 }, (_, k) => cnk(n, k)));

function factorial(n) {
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

function rotateLeft(a, l, r) {
  const t = a[l];
  for (let i = l; i < r; i++) a[i] = a[i + 1];
  a[r] = t;
}

function rotateRight(a, l, r) {
  const t = a[r];
  for (let i = r; i > l; i--) a[i] = a[i - 1];
  a[l] = t;
}

// Scratch shared by permGet/permSet (single-threaded; never nested).
const OUR = new Array(12);

// Index of the arrangement of cubies start..end inside perm (length 8 for
// corners, 12 for edges). fromEnd scans the slots from the far end, which is
// how the E-slice coordinate is counted.
export function permGet(perm, start, end, fromEnd) {
  const maxOur = end - start;
  const maxB = factorial(maxOur + 1);
  const maxAll = perm.length - 1;
  const our = OUR;
  for (let i = 0; i <= maxOur; i++) our[i] = -1;
  let a = 0;
  let b = 0;
  let x = 0;
  if (fromEnd) {
    for (let j = maxAll; j >= 0; j--) {
      if (start <= perm[j] && perm[j] <= end) {
        a += CNK[maxAll - j][x + 1];
        our[maxOur - x] = perm[j];
        x++;
      }
    }
  } else {
    for (let j = 0; j <= maxAll; j++) {
      if (start <= perm[j] && perm[j] <= end) {
        a += CNK[j][x + 1];
        our[x] = perm[j];
        x++;
      }
    }
  }
  for (let j = maxOur; j >= 0; j--) {
    let k = 0;
    while (our[j] !== start + j) {
      rotateLeft(our, 0, j);
      k++;
    }
    b = (j + 1) * b + k;
  }
  return a * maxB + b;
}

// Inverse of permGet: writes the cubies start..end into perm as index says;
// every other slot is left -1 (a coordinate never reads those slots).
export function permSet(perm, index, start, end, fromEnd) {
  const maxOur = end - start;
  const maxB = factorial(maxOur + 1);
  const maxAll = perm.length - 1;
  const our = OUR;
  for (let i = 0; i <= maxOur; i++) our[i] = i + start;
  let b = index % maxB;
  let a = (index / maxB) | 0;
  for (let i = 0; i <= maxAll; i++) perm[i] = -1;
  for (let j = 1; j <= maxOur; j++) {
    let k = b % (j + 1);
    b = (b / (j + 1)) | 0;
    while (k > 0) {
      rotateRight(our, 0, j);
      k--;
    }
  }
  let x = maxOur;
  if (fromEnd) {
    for (let j = 0; j <= maxAll; j++) {
      const c = CNK[maxAll - j][x + 1];
      if (a - c >= 0) {
        perm[j] = our[maxOur - x];
        a -= c;
        x--;
      }
    }
  } else {
    for (let j = maxAll; j >= 0; j--) {
      const c = CNK[j][x + 1];
      if (a - c >= 0) {
        perm[j] = our[x];
        a -= c;
        x--;
      }
    }
  }
}

export function twistGet(c) {
  let v = 0;
  for (let i = 0; i <= 6; i++) v = 3 * v + c.co[i];
  return v;
}

export function twistSet(c, twist) {
  let parity = 0;
  for (let i = 6; i >= 0; i--) {
    const ori = twist % 3;
    twist = (twist / 3) | 0;
    c.co[i] = ori;
    parity += ori;
  }
  c.co[7] = (3 - (parity % 3)) % 3;
}

export function flipGet(c) {
  let v = 0;
  for (let i = 0; i <= 10; i++) v = 2 * v + c.eo[i];
  return v;
}

export function flipSet(c, flip) {
  let parity = 0;
  for (let i = 10; i >= 0; i--) {
    const ori = flip % 2;
    flip = (flip / 2) | 0;
    c.eo[i] = ori;
    parity += ori;
  }
  c.eo[11] = (2 - (parity % 2)) % 2;
}

export function cornerParity(c) {
  let s = 0;
  for (let i = 7; i >= 1; i--)
    for (let j = i - 1; j >= 0; j--) if (c.cp[j] > c.cp[i]) s++;
  return s % 2;
}

// --- tables ----------------------------------------------------------------
const N_TWIST = 2187;
const N_FLIP = 2048;
const N_FRTOBR = 11880;
const N_SLICE = 495;
const N_SLICE2 = 24;
const N_URFTODLF = 20160;
const N_URTODF = 20160;
const N_URTOUL = 1320;
const N_UBTODF = 1320;

// Phase 2's moves: U, U2, U', R2, F2, D, D2, D', L2, B2.
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;

// Corner parity after a move: a quarter turn flips it, a half turn keeps it.
const PARITY_MOVE = [
  [1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1],
  [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
];

// The moves allowed after a move of face `last` (6 = start): never the same
// face twice running, and two opposite faces only in the order U D, R L, F B.
const NEXT1 = Array.from({ length: 7 }, (_, last) => {
  const out = [];
  for (let face = 0; face < 6; face++)
    if (last === 6 || (face !== last && face !== last - 3))
      for (let p = 0; p < 3; p++) out.push(face * 3 + p);
  return Int8Array.from(out);
});
const NEXT2 = Array.from({ length: 7 }, (_, last) =>
  Int8Array.from(MOVES2.filter((m) => last === 6 || (((m / 3) | 0) !== last && ((m / 3) | 0) !== last - 3))),
);

let T = null;

// A move table for one coordinate: table[i * 18 + m] is the coordinate after
// move m from the cube the coordinate's set() builds for i.
function buildMoveTable(size, setFn, getFn) {
  const table = new Int32Array(size * 18);
  const c = newCube();
  for (let i = 0; i < size; i++) {
    setFn(c, i);
    for (let j = 0; j < 6; j++) {
      for (let k = 0; k < 3; k++) {
        applyBasic(c, BASIC[j]);
        const v = getFn(c);
        if (v < size) table[i * 18 + j * 3 + k] = v;
      }
      applyBasic(c, BASIC[j]);
    }
  }
  return table;
}

// BFS depths for a combined coordinate (coord, slice), indexed
// coord*495+slice, where slice moves by sliceMove. Decodes each state once
// and walks all 18 moves, instead of re-decoding for every transition.
function buildSlicePruning(coordTable, sliceMove) {
  const nCoord = coordTable.length / 18;
  const size = nCoord * 495;
  const table = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  table[0] = 0;
  let head = 0;
  let tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const i = queue[head++];
    const slice = i % 495;
    const coord = (i / 495) | 0;
    const d = table[i] + 1;
    const crow = coord * 18;
    const srow = slice * 18;
    for (let m = 0; m < 18; m++) {
      const j = coordTable[crow + m] * 495 + sliceMove[srow + m];
      if (table[j] === 255) {
        table[j] = d;
        queue[tail++] = j;
      }
    }
  }
  return table;
}

// BFS depths for a phase-2 combined coordinate (coord, slicePerm, parity),
// indexed (coord*24+slicePerm)*2+parity, moves restricted to MOVES2.
// Decodes each state once per expansion.
function buildPhase2Pruning(coordTable, slicePermMove) {
  const size = 20160 * 24 * 2;
  const table = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  table[0] = 0;
  let head = 0;
  let tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const i = queue[head++];
    const parity = i & 1;
    const s = i >> 1;
    const slice = s % 24;
    const coord = (s / 24) | 0;
    const d = table[i] + 1;
    const crow = coord * 18;
    const srow = slice * 18;
    const prow = parity * 18;
    for (let k = 0; k < MOVES2.length; k++) {
      const m = MOVES2[k];
      const j = (coordTable[crow + m] * 24 + slicePermMove[srow + m]) * 2 + PARITY_MOVE[parity][m];
      if (table[j] === 255) {
        table[j] = d;
        queue[tail++] = j;
      }
    }
  }
  return table;
}

export function initTables() {
  if (T) return T;
  const t = {};
  t.twist = buildMoveTable(N_TWIST, (c, i) => twistSet(c, i), twistGet);
  t.flip = buildMoveTable(N_FLIP, (c, i) => flipSet(c, i), flipGet);
  t.frtoBr = buildMoveTable(N_FRTOBR, (c, i) => permSet(c.ep, i, 8, 11, true), (c) => permGet(c.ep, 8, 11, true));
  t.urftodlf = buildMoveTable(N_URFTODLF, (c, i) => permSet(c.cp, i, 0, 5, false), (c) => permGet(c.cp, 0, 5, false));
  t.urtodf = buildMoveTable(N_URTODF, (c, i) => permSet(c.ep, i, 0, 5, false), (c) => permGet(c.ep, 0, 5, false));
  t.urtoul = buildMoveTable(N_URTOUL, (c, i) => permSet(c.ep, i, 0, 2, false), (c) => permGet(c.ep, 0, 2, false));
  t.ubtodf = buildMoveTable(N_UBTODF, (c, i) => permSet(c.ep, i, 3, 5, false), (c) => permGet(c.ep, 3, 5, false));

  // sliceMove[s][m]: the slice (combination part of FRtoBR) after move m.
  t.sliceMove = new Int32Array(N_SLICE * 18);
  for (let s = 0; s < N_SLICE; s++)
    for (let m = 0; m < 18; m++) t.sliceMove[s * 18 + m] = (t.frtoBr[s * 24 * 18 + m] / 24) | 0;
  // slicePermMove[p][m]: FRtoBR after a phase-2 move from permutation p
  // (combination 0 stays 0 under phase-2 moves, so the value stays under 24).
  t.slicePermMove = new Int32Array(N_SLICE2 * 18);
  for (let p = 0; p < N_SLICE2; p++)
    for (let m = 0; m < 18; m++) t.slicePermMove[p * 18 + m] = t.frtoBr[p * 18 + m];

  // merge[x][y]: the URtoDF coordinate from URtoUL x and UBtoDF y, for the
  // phase-2 start where all six edges sit in the eight U/D slots (so both
  // coordinates are under 336). -1 where the two halves would collide.
  t.merge = new Int32Array(336 * 336);
  const a = newCube();
  const b = newCube();
  for (let x = 0; x < 336; x++) {
    for (let y = 0; y < 336; y++) {
      permSet(a.ep, x, 0, 2, false);
      permSet(b.ep, y, 3, 5, false);
      let bad = false;
      for (let i = 0; i < 8; i++) {
        if (a.ep[i] !== -1) {
          if (b.ep[i] !== -1) {
            bad = true;
            break;
          }
          b.ep[i] = a.ep[i];
        }
      }
      t.merge[x * 336 + y] = bad ? -1 : permGet(b.ep, 0, 5, false);
    }
  }

  t.sliceTwist = buildSlicePruning(t.twist, t.sliceMove);
  t.sliceFlip = buildSlicePruning(t.flip, t.sliceMove);
  t.sliceUrftodlfParity = buildPhase2Pruning(t.urftodlf, t.slicePermMove);
  t.sliceUrtodfParity = buildPhase2Pruning(t.urtodf, t.slicePermMove);
  T = t;
  return t;
}

export function getTables() {
  return T;
}

// --- search ----------------------------------------------------------------
// Two-phase search with iterative deepening. Phase 1 drives twist, flip and
// slice to zero (the subgroup <U, D, R2, F2, L2, B2>); phase 2 finishes inside
// that subgroup. The first solution found is kept, then the search goes on
// for shorter ones until the node budget is spent — that is what beats the
// house baseline, which stops at its first solution of at most 22 moves.
// The budget is counted in search nodes, never in wall time, so two runs of
// this program on the same set answer byte for byte the same.

export function solveCube(cube, nodes = NODES_PER_CUBE, phase2Cap = PHASE2_CAP, minD1 = 0, first = false) {
  initTables();
  const flip0 = flipGet(cube);
  const twist0 = twistGet(cube);
  const frtobr0 = permGet(cube.ep, 8, 11, true);
  const slice0 = (frtobr0 / 24) | 0;
  const parity0 = cornerParity(cube);
  const urftodlf0 = permGet(cube.cp, 0, 5, false);
  const urtoul0 = permGet(cube.ep, 0, 2, false);
  const ubtodf0 = permGet(cube.ep, 3, 5, false);

  const path = new Int8Array(64);
  let best = null;
  let bestLen = MAX_LENGTH + 1;
  let bestD1 = -1;
  let bestD2 = -1;
  let firstD1 = -1;
  let firstD2 = -1;
  let spent = 0;
  let spent2 = 0;
  let capHit = false;
  let stop = false;
  let firstNodes = -1;
  let phase2Calls = 0;

  // Local aliases: the recursive search reads these tables millions of times,
  // and a property lookup on T per node is measurable.
  const flipT = T.flip;
  const twistT = T.twist;
  const sliceMoveT = T.sliceMove;
  const urtodfT = T.urtodf;
  const urftodlfT = T.urftodlf;
  const slicePermMoveT = T.slicePermMove;
  const sliceFlipT = T.sliceFlip;
  const sliceTwistT = T.sliceTwist;
  const sliceUrtodfParityT = T.sliceUrtodfParity;
  const sliceUrftodlfParityT = T.sliceUrftodlfParity;
  const frtoBrT = T.frtoBr;
  const urtoulT = T.urtoul;
  const ubtodfT = T.ubtodf;
  const mergeT = T.merge;

  const dist1 = (flip, twist, slice) => {
    const a = sliceFlipT[flip * N_SLICE + slice];
    const b = sliceTwistT[twist * N_SLICE + slice];
    return a > b ? a : b;
  };
  const dist2 = (urtodf, urftodlf, frtobr, parity) => {
    const a = sliceUrtodfParityT[(urtodf * N_SLICE2 + frtobr) * 2 + parity];
    const b = sliceUrftodlfParityT[(urftodlf * N_SLICE2 + frtobr) * 2 + parity];
    return a > b ? a : b;
  };

  function phase2(depth, togo, urtodf, urftodlf, frtobr, parity, last) {
    if (++spent > nodes) {
      stop = true;
      return false;
    }
    if (++spent2 > phase2Cap) {
      capHit = true;
      return false;
    }
    if (togo === 0) return dist2(urtodf, urftodlf, frtobr, parity) === 0;
    if (dist2(urtodf, urftodlf, frtobr, parity) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      if (
        phase2(
          depth + 1,
          togo - 1,
          urtodfT[urtodf * 18 + m],
          urftodlfT[urftodlf * 18 + m],
          slicePermMoveT[frtobr * 18 + m],
          PARITY_MOVE[parity][m],
          (m / 3) | 0,
        )
      )
        return true;
      if (stop || capHit) return false;
    }
    return false;
  }

  function startPhase2(d1) {
    phase2Calls++;
    let urftodlf = urftodlf0;
    let frtobr = frtobr0;
    let parity = parity0;
    let urtoul = urtoul0;
    let ubtodf = ubtodf0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urftodlf = urftodlfT[urftodlf * 18 + m];
      frtobr = frtoBrT[frtobr * 18 + m];
      parity = PARITY_MOVE[parity][m];
      urtoul = urtoulT[urtoul * 18 + m];
      ubtodf = ubtodfT[ubtodf * 18 + m];
    }
    const urtodf = mergeT[urtoul * 336 + ubtodf];
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    // At the end of phase 1 the E-slice edges sit in the E slots, so the
    // combination part of frtobr is 0 and frtobr itself is the 0..23 slice
    // permutation the phase-2 tables are indexed by.
    const slicePerm = frtobr % N_SLICE2;
    const d2min = dist2(urtodf, urftodlf, slicePerm, parity);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      spent2 = 0;
      capHit = false;
      if (phase2(d1, d2, urtodf, urftodlf, slicePerm, parity, last)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        bestD1 = d1;
        bestD2 = d2;
        if (firstNodes < 0) {
          firstNodes = spent;
          firstD1 = d1;
          firstD2 = d2;
        }
        if (first) stop = true;
        return;
      }
      if (stop) return;
      // This path's phase-2 tree is too big to finish cheaply; spend the
      // budget on the next phase-1 path instead of proving this one out.
      if (capHit) return;
    }
  }

  function phase1(depth, togo, flip, twist, slice, last) {
    if (++spent > nodes) {
      stop = true;
      return;
    }
    if (togo === 0) {
      // Skip a phase-1 tail that is itself a phase-2 move: the same solution
      // is found with that move counted as phase 2's first move instead.
      // Also skip shallow phase-1 solutions when minD1 says so: their
      // phase-2 depth is too large to search cheaply, and a deeper phase-1
      // path reaches the same totals with a shallow, cheap phase 2.
      if (dist1(flip, twist, slice) === 0 && depth >= minD1 && (depth === 0 || !IN_MOVES2[path[depth - 1]]))
        startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(
        depth + 1,
        togo - 1,
        flipT[flip * 18 + m],
        twistT[twist * 18 + m],
        sliceMoveT[slice * 18 + m],
        (m / 3) | 0,
      );
      if (stop) return;
    }
  }

  for (let d1 = 0; d1 < bestLen && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6);
  if (best === null) {
    // Practically unreachable at this budget, but never answer a cube with
    // nothing: spend ten times more, and drop the phase-1 depth floor so
    // the retry searches the whole space.
    return solveCube(cube, nodes * 10, phase2Cap, 0, first);
  }
  return { moves: best, nodes: spent, firstNodes, phase2Calls, firstD1, firstD2, bestD1, bestD2 };
}

// --- main ------------------------------------------------------------------
function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  initTables();
  for (const id of readdirSync(I).sort()) {
    const cube = cubeFromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    const { moves } = solveCube(cube);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
  }
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) main();
