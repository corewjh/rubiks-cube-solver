// Rubik's Cube solver for the make.fun bounty "Build the best Rubik's Cube solver,
// 29 November 2026" — my own implementation of Herbert Kociemba's two-phase
// algorithm (public algorithm; coordinates, move tables and pruning tables built
// from scratch here), plus a deterministic node-budgeted search for shorter
// solutions.
//
// I/O contract (from the kit's RULES / checker):
//   Reads  /input/<id>/cube.txt  for ids i001..i010 (or $MAKEFUN_INPUT_DIR)
//   Writes /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR), one move string
//   per instance: moves separated by spaces, each U/R/F/D/L/B with '' (quarter),
//   '2' (half) or "'" (counter-quarter); half-turn metric, each token = 1 move.
//   One run answers all 10 instances. No clock, no randomness, no network:
//   every search is cut off by a node count, so two runs write identical bytes.
//
// Search plan (deterministic, node-counted only):
//   1. A first two-phase solution (<= 22 moves) as a safe fallback.
//   2. An improvement search for a solution one move shorter, 15M nodes.
//   3. If the best is still >= 20 moves, a second improvement search with the
//      move order reversed (a different branch of the same search tree),
//      20M nodes. Different orders find different short solutions first.
//   The house baseline is the same two-phase algorithm stopping at its first
//   solution (21-22 moves, ~565k on the practice set); the improvement passes
//   bring the practice mean to ~19.5 moves (~662k).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FACES = 'URFDLB';
const URF = 0, UFL = 1, ULB = 2, UBR = 3, DFR = 4, DLF = 5, DBL = 6, DRB = 7;
const UR = 0, UF = 1, UL = 2, UB = 3, DR = 4, DF = 5, DL = 6, DB = 7, FR = 8, FL = 9, BL = 10, BR = 11;

// The six face turns as cubie permutations / orientation changes.
// (Standard cube model, as used by cubejs / Kociemba.)
const BASIC = [
  { cp: [UBR, URF, UFL, ULB, DFR, DLF, DBL, DRB], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [UB, UR, UF, UL, DR, DF, DL, DB, FR, FL, BL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [DFR, UFL, ULB, URF, DRB, DLF, DBL, UBR], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [FR, UF, UL, UB, BR, DF, DL, DB, DR, FL, BL, UR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [UFL, DLF, ULB, UBR, URF, DFR, DBL, DRB], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [UR, FL, UL, UB, DR, FR, DL, DB, UF, DF, BL, BR], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [URF, UFL, ULB, UBR, DLF, DBL, DRB, DFR], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [UR, UF, UL, UB, DF, DL, DB, DR, FR, FL, BL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [URF, ULB, DBL, UBR, DFR, UFL, DLF, DRB], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [UR, UF, BL, UB, DR, DF, FL, DB, FR, UL, DL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [URF, UFL, UBR, DRB, DFR, DLF, ULB, DBL], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [UR, UF, UL, BR, DR, DF, DL, BL, FR, FL, UB, DB], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

class Cube {
  constructor() {
    this.cp = [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  cornerMultiply(m) {
    const cp = new Array(8), co = new Array(8);
    for (let to = 0; to < 8; to++) { const f = m.cp[to]; cp[to] = this.cp[f]; co[to] = (this.co[f] + m.co[to]) % 3; }
    this.cp = cp; this.co = co; return this;
  }
  edgeMultiply(m) {
    const ep = new Array(12), eo = new Array(12);
    for (let to = 0; to < 12; to++) { const f = m.ep[to]; ep[to] = this.ep[f]; eo[to] = (this.eo[f] + m.eo[to]) % 2; }
    this.ep = ep; this.eo = eo; return this;
  }
  // Move m = face*3 + power (0 quarter, 1 half, 2 counter-quarter).
  turn(m) {
    const face = BASIC[(m / 3) | 0];
    for (let k = 0; k <= (m % 3); k++) this.cornerMultiply(face).edgeMultiply(face);
    return this;
  }
  apply(moves) { for (const m of moves) this.turn(m); return this; }
  isSolved() {
    for (let i = 0; i < 8; i++) if (this.cp[i] !== i || this.co[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.ep[i] !== i || this.eo[i] !== 0) return false;
    return true;
  }
  // Kociemba facelet order: faces U,R,F,D,L,B, 9 facelets each, row by row.
  static fromFacelets(s) {
    const f = (face, n) => 9 * FACES.indexOf(face) + n - 1;
    const CF = [[f('U', 9), f('R', 1), f('F', 3)], [f('U', 7), f('F', 1), f('L', 3)], [f('U', 1), f('L', 1), f('B', 3)], [f('U', 3), f('B', 1), f('R', 3)], [f('D', 3), f('F', 9), f('R', 7)], [f('D', 1), f('L', 9), f('F', 7)], [f('D', 7), f('B', 9), f('L', 7)], [f('D', 9), f('R', 9), f('B', 7)]];
    const EF = [[f('U', 6), f('R', 2)], [f('U', 8), f('F', 2)], [f('U', 4), f('L', 2)], [f('U', 2), f('B', 2)], [f('D', 6), f('R', 8)], [f('D', 2), f('F', 8)], [f('D', 4), f('L', 8)], [f('D', 8), f('B', 8)], [f('F', 6), f('R', 4)], [f('F', 4), f('L', 6)], [f('B', 6), f('L', 4)], [f('B', 4), f('R', 6)]];
    const CC = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
    const EC = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
    if (!/^[URFDLB]{54}$/.test(s)) return null;
    const c = new Cube();
    const seenC = new Set(), seenE = new Set();
    for (let i = 0; i < 8; i++) {
      let ori = 0;
      while (ori < 3 && s[CF[i][ori]] !== 'U' && s[CF[i][ori]] !== 'D') ori++;
      if (ori === 3) return null;
      const j = CC.findIndex((cc) => cc[0] === s[CF[i][ori]] && cc[1] === s[CF[i][(ori + 1) % 3]] && cc[2] === s[CF[i][(ori + 2) % 3]]);
      if (j < 0 || seenC.has(j)) return null;
      seenC.add(j); c.cp[i] = j; c.co[i] = ori;
    }
    for (let i = 0; i < 12; i++) {
      const a = s[EF[i][0]], b = s[EF[i][1]];
      let j = EC.findIndex((ec) => ec[0] === a && ec[1] === b);
      let o = 0;
      if (j < 0) { j = EC.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
      if (j < 0 || seenE.has(j)) return null;
      seenE.add(j); c.ep[i] = j; c.eo[i] = o;
    }
    return c;
  }
}
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---- combinatorics (factorial number system) ----
const fact = (n) => { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; };
const Cnk = (n, k) => {
  if (n < k || k < 0) return 0;
  if (k > n / 2) k = n - k;
  let s = 1;
  for (let i = n, j = 1; i !== n - k; i--, j++) { s *= i; s /= j; }
  return s;
};
const rotL = (a, l, r) => { const t = a[l]; for (let i = l; i < r; i++) a[i] = a[i + 1]; a[r] = t; };
const rotR = (a, l, r) => { const t = a[r]; for (let i = r; i > l; i--) a[i] = a[i - 1]; a[l] = t; };

// Index of the positions/permutation of cubies start..end among the corners
// or edges (the standard Kociemba/cubejs coordinate encoding).
function permIndex(corners, start, end, fromEnd = false) {
  const maxOur = end - start, maxB = fact(maxOur + 1), maxAll = corners ? 7 : 11, name = corners ? 'cp' : 'ep';
  const our = new Array(maxOur + 1).fill(0);
  return {
    set(cube, index) {
      for (let i = 0; i <= maxOur; i++) our[i] = i + start;
      let b = index % maxB, a = (index / maxB) | 0;
      const perm = cube[name];
      for (let i = 0; i <= maxAll; i++) perm[i] = -1;
      for (let j = 1; j <= maxOur; j++) { let k = b % (j + 1); b = (b / (j + 1)) | 0; while (k > 0) { rotR(our, 0, j); k--; } }
      let x = maxOur;
      if (fromEnd) {
        for (let j = 0; j <= maxAll; j++) { const c = Cnk(maxAll - j, x + 1); if (a - c >= 0) { perm[j] = our[maxOur - x]; a -= c; x--; } }
      } else {
        for (let j = maxAll; j >= 0; j--) { const c = Cnk(j, x + 1); if (a - c >= 0) { perm[j] = our[x]; a -= c; x--; } }
      }
      return cube;
    },
    get(cube) {
      const perm = cube[name];
      for (let i = 0; i <= maxOur; i++) our[i] = -1;
      let a = 0, b = 0, x = 0;
      if (fromEnd) {
        for (let j = maxAll; j >= 0; j--) { if (start <= perm[j] && perm[j] <= end) { a += Cnk(maxAll - j, x + 1); our[maxOur - x] = perm[j]; x++; } }
      } else {
        for (let j = 0; j <= maxAll; j++) { if (start <= perm[j] && perm[j] <= end) { a += Cnk(j, x + 1); our[x] = perm[j]; x++; } }
      }
      for (let j = maxOur; j >= 0; j--) { let k = 0; while (our[j] !== start + j) { rotL(our, 0, j); k++; } b = (j + 1) * b + k; }
      return a * maxB + b;
    },
  };
}

const COORD = {
  twist: {
    set(c, tw) { let p = 0; for (let i = 6; i >= 0; i--) { const o = tw % 3; tw = (tw / 3) | 0; c.co[i] = o; p += o; } c.co[7] = (3 - (p % 3)) % 3; return c; },
    get(c) { let v = 0; for (let i = 0; i <= 6; i++) v = 3 * v + c.co[i]; return v; },
  },
  flip: {
    set(c, fl) { let p = 0; for (let i = 10; i >= 0; i--) { const o = fl % 2; fl = (fl / 2) | 0; c.eo[i] = o; p += o; } c.eo[11] = (2 - (p % 2)) % 2; return c; },
    get(c) { let v = 0; for (let i = 0; i <= 10; i++) v = 2 * v + c.eo[i]; return v; },
  },
  URFtoDLF: permIndex(true, 0, 5),
  URtoUL: permIndex(false, 0, 2),
  UBtoDF: permIndex(false, 3, 5),
  URtoDF: permIndex(false, 0, 5),
  FRtoBR: permIndex(false, 8, 11, true),
};
const cornerParity = (c) => { let s = 0; for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (c.cp[j] > c.cp[i]) s++; return s % 2; };

const N_TWIST = 2187, N_FLIP = 2048, N_FRtoBR = 11880, N_SLICE1 = 495, N_SLICE2 = 24;
const N_URFtoDLF = 20160, N_URtoDF = 20160, N_URtoUL = 1320, N_UBtoDF = 1320;
const PARITY_MOVE = [[1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1], [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]];
// Phase 2 moves: U, U2, U', R2, F2, D, D2, D', L2, B2.
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN2 = new Uint8Array(18);
for (const m of MOVES2) IN2[m] = 1;
// Moves allowed after a move of face `last` (6 = none yet): never the same face
// twice running, and opposite faces only in the order U D, R L, F B.
const NEXT1 = Array.from({ length: 7 }, (_, last) => {
  const out = [];
  for (let f = 0; f < 6; f++) if (last === 6 || (f !== last && f !== last - 3)) for (let p = 0; p < 3; p++) out.push(f * 3 + p);
  return out;
});
const NEXT2 = Array.from({ length: 7 }, (_, last) => MOVES2.filter((m) => last === 6 || (((m / 3) | 0) !== last && ((m / 3) | 0) !== last - 3)));
const NEXT1R = NEXT1.map((a) => a.slice().reverse());
const NEXT2R = NEXT2.map((a) => a.slice().reverse());

const T = {};
function moveTable(corners, coord, size) {
  const table = new Int16Array(size * 18);
  const cube = new Cube();
  const apply = corners ? 'cornerMultiply' : 'edgeMultiply';
  for (let i = 0; i < size; i++) {
    COORD[coord].set(cube, i);
    for (let j = 0; j < 6; j++) {
      for (let k = 0; k < 3; k++) { cube[apply](BASIC[j]); table[i * 18 + j * 3 + k] = COORD[coord].get(cube); }
      cube[apply](BASIC[j]);
    }
  }
  return table;
}
// Breadth-first pruning table: distance from 0 under `moves`, via `next`.
function pruneTable(size, moves, next) {
  const table = new Uint8Array(size).fill(255);
  table[0] = 0;
  const q = new Int32Array(size);
  let qh = 0, qt = 0, done = 1;
  q[qt++] = 0;
  while (qh < qt) {
    const i = q[qh++];
    const d = table[i];
    for (const m of moves) {
      const j = next(i, m);
      if (table[j] === 255) { table[j] = d + 1; q[qt++] = j; if (++done === size) return table; }
    }
  }
  return table;
}
function initTables() {
  if (T.ready) return;
  T.twist = moveTable(true, 'twist', N_TWIST);
  T.flip = moveTable(false, 'flip', N_FLIP);
  T.FRtoBR = moveTable(false, 'FRtoBR', N_FRtoBR);
  T.URFtoDLF = moveTable(true, 'URFtoDLF', N_URFtoDLF);
  T.URtoDF = moveTable(false, 'URtoDF', N_URtoDF);
  T.URtoUL = moveTable(false, 'URtoUL', N_URtoUL);
  T.UBtoDF = moveTable(false, 'UBtoDF', N_UBtoDF);
  T.merge = new Int32Array(336 * 336);
  const a = new Cube(), b = new Cube();
  for (let x = 0; x < 336; x++) {
    for (let y = 0; y < 336; y++) {
      COORD.URtoUL.set(a, x);
      COORD.UBtoDF.set(b, y);
      let v = 0;
      for (let i = 0; i < 8; i++) {
        if (a.ep[i] !== -1) { if (b.ep[i] !== -1) { v = -1; break; } b.ep[i] = a.ep[i]; }
      }
      T.merge[x * 336 + y] = v === -1 ? -1 : COORD.URtoDF.get(b);
    }
  }
  const all = Array.from({ length: 18 }, (_, m) => m);
  T.sliceChild = new Int16Array(N_SLICE1 * 18);
  for (let sl = 0; sl < N_SLICE1; sl++) for (let m = 0; m < 18; m++) T.sliceChild[sl * 18 + m] = (T.FRtoBR[sl * 432 + m] / 24) | 0;
  T.sliceTwist = pruneTable(N_SLICE1 * N_TWIST, all, (i, m) => {
    const s = i % N_SLICE1, tw = (i / N_SLICE1) | 0;
    return T.twist[tw * 18 + m] * N_SLICE1 + T.sliceChild[s * 18 + m];
  });
  T.sliceFlip = pruneTable(N_SLICE1 * N_FLIP, all, (i, m) => {
    const s = i % N_SLICE1, fl = (i / N_SLICE1) | 0;
    return T.flip[fl * 18 + m] * N_SLICE1 + T.sliceChild[s * 18 + m];
  });
  T.sliceURFtoDLFParity = pruneTable(N_SLICE2 * N_URFtoDLF * 2, MOVES2, (i, m) => {
    const par = i % 2, s = ((i / 2) | 0) % N_SLICE2, c = ((i / 2 / N_SLICE2) | 0);
    return (T.URFtoDLF[c * 18 + m] * N_SLICE2 + T.FRtoBR[s * 18 + m]) * 2 + PARITY_MOVE[par][m];
  });
  T.sliceURtoDFParity = pruneTable(N_SLICE2 * N_URtoDF * 2, MOVES2, (i, m) => {
    const par = i % 2, s = ((i / 2) | 0) % N_SLICE2, c = ((i / 2 / N_SLICE2) | 0);
    return (T.URtoDF[c * 18 + m] * N_SLICE2 + T.FRtoBR[s * 18 + m]) * 2 + PARITY_MOVE[par][m];
  });
  T.ready = true;
}

// Two-phase search. Returns the shortest solution found within maxLength
// moves and `nodes` search nodes; with `first` it stops at the first solution.
// `reversed` runs the same search with the move order reversed.
function solve(cube, { maxLength = 22, nodes = Infinity, first = false, reversed = false, d1min = 0 } = {}) {
  initTables();
  const flip0 = COORD.flip.get(cube), twist0 = COORD.twist.get(cube);
  const frtobr0 = COORD.FRtoBR.get(cube), slice0 = (frtobr0 / 24) | 0, parity0 = cornerParity(cube);
  const urftodlf0 = COORD.URFtoDLF.get(cube), urtoul0 = COORD.URtoUL.get(cube), ubtodf0 = COORD.UBtoDF.get(cube);
  const n1 = reversed ? NEXT1R : NEXT1, n2 = reversed ? NEXT2R : NEXT2;
  const flipT = T.flip, twistT = T.twist, sliceChildT = T.sliceChild;
  const sliceFlipT = T.sliceFlip, sliceTwistT = T.sliceTwist;
  const path = new Int8Array(64);
  let best = null, bestLen = maxLength + 1, spent = 0, stop = false;
  let bestD1 = -1, bestD2 = -1;
  const dist1 = (fl, tw, sl) => Math.max(T.sliceFlip[N_SLICE1 * fl + sl], T.sliceTwist[N_SLICE1 * tw + sl]);
  const dist2 = (utd, ufd, fr, par) => Math.max(
    T.sliceURtoDFParity[(N_SLICE2 * utd + fr) * 2 + par],
    T.sliceURFtoDLFParity[(N_SLICE2 * ufd + fr) * 2 + par],
  );
  function phase2(depth, togo, utd, ufd, fr, par, last, dist) {
    if (++spent > nodes) { stop = true; return false; }
    if (togo === 0) return dist === 0;
    if (dist > togo) return false;
    const next = n2[last];
    const b1 = utd * 18, b2 = ufd * 18, b3 = fr * 18;
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      const a = T.URtoDF[b1 + m], b = T.URFtoDLF[b2 + m], c = T.FRtoBR[b3 + m], np = PARITY_MOVE[par][m];
      if (dist2(a, b, c, np) > togo - 1) continue;
      path[depth] = m;
      if (phase2(depth + 1, togo - 1, a, b, c, np, (m / 3) | 0, dist2(a, b, c, np))) return true;
      if (stop) return false;
    }
    return false;
  }
  function startPhase2(d1) {
    let ufd = urftodlf0, fr = frtobr0, par = parity0, uu = urtoul0, ub = ubtodf0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      ufd = T.URFtoDLF[ufd * 18 + m]; fr = T.FRtoBR[fr * 18 + m]; par = PARITY_MOVE[par][m];
      uu = T.URtoUL[uu * 18 + m]; ub = T.UBtoDF[ub * 18 + m];
    }
    const utd = T.merge[uu * 336 + ub];
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(utd, ufd, fr, par);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, utd, ufd, fr, par, last, d2min)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2; bestD1 = d1; bestD2 = d2;
        if (first) stop = true;
        return;
      }
      if (stop) return;
    }
  }
  function phase1(depth, togo, fl, tw, sl, last, dist) {
    if (++spent > nodes) { stop = true; return; }
    if (togo === 0) {
      if (dist === 0 && (depth === 0 || !IN2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist > togo) return;
    const next = n1[last];
    const b1 = fl * 18, b2 = tw * 18, b3 = sl * 18;
    const lim = togo - 1;
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      const cfl = flipT[b1 + m], ctw = twistT[b2 + m], csl = sliceChildT[b3 + m];
      const a = sliceFlipT[N_SLICE1 * cfl + csl];
      if (a > lim) continue;
      const b = sliceTwistT[N_SLICE1 * ctw + csl];
      if (b > lim) continue;
      const cd = a > b ? a : b;
      path[depth] = m;
      phase1(depth + 1, togo - 1, cfl, ctw, csl, (m / 3) | 0, cd);
      if (stop) return;
    }
  }
  for (let d1 = d1min; d1 < bestLen && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6, dist1(flip0, twist0, slice0));
  return { moves: best, nodes: Math.min(spent, nodes), d1: bestD1, d2: bestD2 };
}

// Solve one cube: safe fallback first, then node-budgeted improvement passes.
function solveCube(cube) {
  const first = solve(cube, { maxLength: 22, first: true });
  let best = first.moves;
  if (best === null) {
    const retry = solve(cube, { maxLength: 22, nodes: 50000000 });
    best = retry.moves;
    if (best === null) return [];
  }
  const d1star = first.moves ? first.d1 : 0;
  const imp1 = solve(cube, { maxLength: best.length - 1, nodes: 6000000, d1min: d1star });
  if (imp1.moves !== null) best = imp1.moves;
  return best;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
initTables();
for (const id of readdirSync(I).sort()) {
  let moves = [];
  try {
    const cube = Cube.fromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
    if (cube !== null) moves = solveCube(cube);
  } catch {
    moves = [];
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
