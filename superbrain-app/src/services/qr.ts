/**
 * Pure TypeScript QR Code generator (ISO/IEC 18004)
 * - Mode: Byte (UTF-8)
 * - Error correction level: M
 * - Versions: 1 through 15 (Version 15-M fits up to 412 bytes)
 *
 * No external dependencies and no React Native imports so it can be
 * verified directly in Node against an independent implementation (e.g. segno).
 */

export interface QrMatrix {
  version: number;
  size: number;
  mask: number;
  /** Row-major boolean matrix: true = dark module, false = light module. */
  modules: boolean[][];
}

// Capacity & Reed-Solomon block definitions for Error Correction Level M, versions 1..15.
// Each entry: [totalDataCodewords, ecCodewordsPerBlock, group1Blocks, group1DataCw, group2Blocks, group2DataCw]
const LEVEL_M_SPECS: ReadonlyArray<
  readonly [number, number, number, number, number, number]
> = [
  [0, 0, 0, 0, 0, 0], // placeholder for 1-indexing
  [16, 10, 1, 16, 0, 0],    // V1  (21x21)  max 14 bytes
  [28, 16, 1, 28, 0, 0],    // V2  (25x25)  max 26 bytes
  [44, 26, 1, 44, 0, 0],    // V3  (29x29)  max 42 bytes
  [64, 18, 2, 32, 0, 0],    // V4  (33x33)  max 62 bytes
  [86, 24, 2, 43, 0, 0],    // V5  (37x37)  max 84 bytes
  [108, 16, 4, 27, 0, 0],   // V6  (41x41)  max 106 bytes
  [124, 18, 4, 31, 0, 0],   // V7  (45x45)  max 122 bytes
  [154, 22, 2, 38, 2, 39],  // V8  (49x49)  max 152 bytes
  [182, 22, 3, 36, 2, 37],  // V9  (53x53)  max 180 bytes
  [216, 26, 4, 43, 1, 44],  // V10 (57x57)  max 213 bytes
  [254, 30, 1, 50, 4, 51],  // V11 (61x61)  max 251 bytes
  [290, 22, 6, 36, 2, 37],  // V12 (65x65)  max 287 bytes
  [334, 22, 8, 37, 1, 38],  // V13 (69x69)  max 331 bytes
  [365, 24, 4, 40, 5, 41],  // V14 (73x73)  max 362 bytes
  [415, 24, 5, 41, 5, 42],  // V15 (77x77)  max 412 bytes
];

// Alignment pattern center coordinates per version (ISO/IEC 18004 Table E.1)
const ALIGNMENT_POSITIONS: ReadonlyArray<readonly number[]> = [
  [],
  [],                     // V1
  [6, 18],                // V2
  [6, 22],                // V3
  [6, 26],                // V4
  [6, 30],                // V5
  [6, 34],                // V6
  [6, 22, 38],            // V7
  [6, 24, 42],            // V8
  [6, 26, 46],            // V9
  [6, 28, 50],            // V10
  [6, 30, 54],            // V11
  [6, 32, 58],            // V12
  [6, 34, 62],            // V13
  [6, 26, 46, 66],        // V14
  [6, 26, 48, 70],        // V15
];

// Precomputed format information bits for EC level M (00), masks 0..7,
// already BCH(15,5) encoded and XORed with 0x5412.
// Bit 14 (MSB) goes first.
const FORMAT_INFO_M: readonly number[] = [
  0x5412,
  0x5125,
  0x5e7c,
  0x5b4b,
  0x45f9,
  0x40ce,
  0x4f97,
  0x4aa0,
];

// GF(256) log/exp tables with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    // shift left by 1
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1];
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function encodeUtf8(str: string): Uint8Array {
  const bytes: number[] = [];
  for (const ch of str) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

function countBitsForVersion(version: number): number {
  return version <= 9 ? 8 : 16;
}

function chooseVersion(byteLength: number): number {
  for (let v = 1; v < LEVEL_M_SPECS.length; v++) {
    const totalDataCw = LEVEL_M_SPECS[v][0];
    const headerBits = 4 + countBitsForVersion(v);
    const maxDataBits = totalDataCw * 8;
    if (headerBits + byteLength * 8 <= maxDataBits) {
      return v;
    }
  }
  throw new Error(`QR payload too large (${byteLength} bytes; max 412 bytes at version 15-M)`);
}

function buildDataCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const totalDataCw = LEVEL_M_SPECS[version][0];
  const capacityBits = totalDataCw * 8;
  const bits: number[] = [];

  const pushBits = (value: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1);
    }
  };

  // Byte mode indicator: 0100
  pushBits(0b0100, 4);
  // Character count (number of bytes)
  pushBits(bytes.length, countBitsForVersion(version));
  // Data bytes
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8);
  }
  // Terminator: up to 4 zero bits
  const remaining = capacityBits - bits.length;
  pushBits(0, Math.min(4, remaining));
  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const out = new Uint8Array(totalDataCw);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bits[i * 8 + j];
    }
    out[i] = b;
  }

  // Pad codewords alternating 0xEC, 0x11
  for (let i = byteCount; i < totalDataCw; i++) {
    out[i] = (i - byteCount) % 2 === 0 ? 0xec : 0x11;
  }
  return out;
}

function interleaveCodewords(data: Uint8Array, version: number): Uint8Array {
  const [, ecCwPerBlock, g1Count, g1Size, g2Count, g2Size] = LEVEL_M_SPECS[version];
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];

  let offset = 0;
  for (let i = 0; i < g1Count; i++) {
    const block = data.slice(offset, offset + g1Size);
    offset += g1Size;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, ecCwPerBlock));
  }
  for (let i = 0; i < g2Count; i++) {
    const block = data.slice(offset, offset + g2Size);
    offset += g2Size;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, ecCwPerBlock));
  }

  const maxDataLen = g2Count > 0 ? g2Size : g1Size;
  const totalLen = data.length + (g1Count + g2Count) * ecCwPerBlock;
  const result = new Uint8Array(totalLen);
  let idx = 0;

  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < dataBlocks.length; b++) {
      if (i < dataBlocks[b].length) {
        result[idx++] = dataBlocks[b][i];
      }
    }
  }
  for (let i = 0; i < ecCwPerBlock; i++) {
    for (let b = 0; b < ecBlocks.length; b++) {
      result[idx++] = ecBlocks[b][i];
    }
  }
  return result;
}

function computeVersionInfo(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  }
  return (version << 12) | rem;
}

function createMatrix(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false));
}

function setModule(
  modules: boolean[][],
  isFunction: boolean[][],
  row: number,
  col: number,
  dark: boolean,
) {
  modules[row][col] = dark;
  isFunction[row][col] = true;
}

function drawFinderPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  top: number,
  left: number,
) {
  const size = modules.length;
  for (let dy = -1; dy <= 7; dy++) {
    const r = top + dy;
    if (r < 0 || r >= size) continue;
    for (let dx = -1; dx <= 7; dx++) {
      const c = left + dx;
      if (c < 0 || c >= size) continue;
      const inOuter = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6;
      const onBorder = inOuter && (dy === 0 || dy === 6 || dx === 0 || dx === 6);
      const inCenter = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4;
      setModule(modules, isFunction, r, c, onBorder || inCenter);
    }
  }
}

function drawAlignmentPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  centerRow: number,
  centerCol: number,
) {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const dark = Math.max(Math.abs(dy), Math.abs(dx)) !== 1;
      setModule(modules, isFunction, centerRow + dy, centerCol + dx, dark);
    }
  }
}

function drawFunctionPatterns(version: number) {
  const size = version * 4 + 17;
  const modules = createMatrix(size);
  const isFunction = createMatrix(size);

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setModule(modules, isFunction, 6, i, i % 2 === 0);
    setModule(modules, isFunction, i, 6, i % 2 === 0);
  }

  // Finder patterns (also overwrite overlapping timing pattern cells cleanly)
  drawFinderPattern(modules, isFunction, 0, 0);
  drawFinderPattern(modules, isFunction, 0, size - 7);
  drawFinderPattern(modules, isFunction, size - 7, 0);

  // Alignment patterns (skipping the three corners occupied by finders)
  const positions = ALIGNMENT_POSITIONS[version];
  for (let i = 0; i < positions.length; i++) {
    for (let j = 0; j < positions.length; j++) {
      const r = positions[i];
      const c = positions[j];
      const isTopLeft = i === 0 && j === 0;
      const isTopRight = i === 0 && j === positions.length - 1;
      const isBottomLeft = i === positions.length - 1 && j === 0;
      if (isTopLeft || isTopRight || isBottomLeft) continue;
      drawAlignmentPattern(modules, isFunction, r, c);
    }
  }

  // Reserve format info strips (both copies)
  for (let i = 0; i <= 5; i++) {
    setModule(modules, isFunction, 8, i, false);
    setModule(modules, isFunction, i, 8, false);
  }
  setModule(modules, isFunction, 8, 7, false);
  setModule(modules, isFunction, 8, 8, false);
  setModule(modules, isFunction, 7, 8, false);
  for (let i = 0; i < 8; i++) {
    setModule(modules, isFunction, 8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setModule(modules, isFunction, size - 1 - i, 8, false);
  }
  // Dark module
  setModule(modules, isFunction, 4 * version + 9, 8, true);

  // Version info blocks (versions >= 7)
  if (version >= 7) {
    const bits = computeVersionInfo(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setModule(modules, isFunction, a, b, bit);
      setModule(modules, isFunction, b, a, bit);
    }
  }

  return { modules, isFunction };
}

function drawFormatBits(modules: boolean[][], mask: number) {
  const size = modules.length;
  const bits = FORMAT_INFO_M[mask];

  // First copy: around top-left finder
  for (let i = 0; i <= 5; i++) {
    modules[8][i] = ((bits >>> (14 - i)) & 1) === 1;
  }
  modules[8][7] = ((bits >>> (14 - 6)) & 1) === 1;
  modules[8][8] = ((bits >>> (14 - 7)) & 1) === 1;
  modules[7][8] = ((bits >>> (14 - 8)) & 1) === 1;
  for (let i = 9; i < 15; i++) {
    modules[14 - i][8] = ((bits >>> (14 - i)) & 1) === 1;
  }

  // Second copy: bottom-left vertical + top-right horizontal
  for (let i = 0; i < 7; i++) {
    modules[size - 1 - i][8] = ((bits >>> (14 - i)) & 1) === 1;
  }
  for (let i = 7; i < 15; i++) {
    modules[8][size - 15 + i] = ((bits >>> (14 - i)) & 1) === 1;
  }
  // Dark module
  modules[size - 8][8] = true;
}

function placeCodewords(
  modules: boolean[][],
  isFunction: boolean[][],
  codewords: Uint8Array,
) {
  const size = modules.length;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip vertical timing column
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const col = right - j;
        const upward = ((right + 1) & 2) === 0;
        const row = upward ? size - 1 - vert : vert;
        if (isFunction[row][col]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        modules[row][col] = dark;
      }
    }
  }
}

function maskCondition(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default: throw new Error(`Invalid mask: ${mask}`);
  }
}

function applyMask(modules: boolean[][], isFunction: boolean[][], mask: number): boolean[][] {
  const size = modules.length;
  const out = modules.map(row => row.slice());
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunction[r][c] && maskCondition(mask, r, c)) {
        out[r][c] = !out[r][c];
      }
    }
  }
  drawFormatBits(out, mask);
  return out;
}

function computePenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: runs of 5+ same-color modules in rows and columns
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (
        v === modules[r][c + 1] &&
        v === modules[r + 1][c] &&
        v === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like pattern 1:1:3:1:1 with 4 light modules on either side
  // ISO/IEC 18004 counts 10111010000 or 00001011101 (40 points each),
  // including the 4-module light quiet zone around the symbol.
  const p1 = [true, false, true, true, true, false, true, false, false, false, false];
  const p2 = [false, false, false, false, true, false, true, true, true, false, true];
  const getModule = (r: number, c: number) =>
    r >= 0 && r < size && c >= 0 && c < size ? modules[r][c] : false;
  const matchRow = (r: number, c: number, pattern: boolean[]) => {
    for (let k = 0; k < 11; k++) {
      if (getModule(r, c + k) !== pattern[k]) return false;
    }
    return true;
  };
  const matchCol = (r: number, c: number, pattern: boolean[]) => {
    for (let k = 0; k < 11; k++) {
      if (getModule(r + k, c) !== pattern[k]) return false;
    }
    return true;
  };
  for (let r = 0; r < size; r++) {
    for (let c = -4; c <= size - 7; c++) {
      if (matchRow(r, c, p1) || matchRow(r, c, p2)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = -4; r <= size - 7; r++) {
      if (matchCol(r, c, p1) || matchCol(r, c, p2)) penalty += 40;
    }
  }

  // Rule 4: balance of dark modules
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const total = size * size;
  // ISO: k = floor(|dark/total * 100 - 50| / 5)
  const k = Math.floor(Math.abs((darkCount * 100) / total - 50) / 5);
  penalty += k * 10;

  return penalty;
}

/**
 * Generate a QR code matrix in byte mode with error correction level M.
 */
export function generateQr(text: string): QrMatrix {
  const bytes = encodeUtf8(text);
  const version = chooseVersion(bytes.length);
  const dataCodewords = buildDataCodewords(bytes, version);
  const allCodewords = interleaveCodewords(dataCodewords, version);

  const { modules, isFunction } = drawFunctionPatterns(version);
  placeCodewords(modules, isFunction, allCodewords);

  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestModules = modules;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(modules, isFunction, mask);
    const penalty = computePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version,
    size: bestModules.length,
    mask: bestMask,
    modules: bestModules,
  };
}
