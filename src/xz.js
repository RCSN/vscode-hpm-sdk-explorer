'use strict';

const fsp = require('node:fs/promises');

// Pure JavaScript XZ decoder (LZMA2 filter). Node's zlib has no xz support and
// Windows' bundled bsdtar is built without liblzma, so .txz toolchains could
// not be extracted there. This streams decoded tar bytes without external tools.

const STREAM_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const MAX_LZMA2_CHUNK = 1 << 21;
const TOP_VALUE = 0x01000000;
const NUM_STATES = 12;
const NUM_POS_STATES_MAX = 16;
const NUM_LEN_TO_POS_STATES = 4;
const MATCH_MIN_LEN = 2;
const PROB_INIT = 1024;

const CHECK_SIZES = { 0: 0, 1: 4, 4: 8, 10: 32 };

const CRC32_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index++) {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? (0xedb88320 ^ (value >>> 1)) >>> 0 : value >>> 1;
  CRC32_TABLE[index] = value;
}

function crc32(buffer, start = 0, end = buffer.length) {
  let crc = 0xffffffff;
  for (let index = start; index < end; index++) crc = CRC32_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function lzma2DictionarySize(property) {
  if (property > 40) throw new Error('Invalid LZMA2 dictionary size');
  if (property === 40) return 0xffffffff;
  return (2 | (property & 1)) * 2 ** (Math.floor(property / 2) + 11);
}

function readVli(buffer, cursor, limit) {
  let value = 0;
  let factor = 1;
  for (let index = 0; index < 9; index++) {
    if (cursor.index >= limit) throw new Error('Invalid xz integer');
    const byte = buffer[cursor.index++];
    value += (byte & 0x7f) * factor;
    if (!(byte & 0x80)) return value;
    factor *= 128;
  }
  throw new Error('Invalid xz integer');
}

async function readVliFromReader(reader) {
  let value = 0;
  let factor = 1;
  for (let index = 0; index < 9; index++) {
    const byte = await reader.readByte();
    if (byte < 0) throw new Error('Truncated xz archive');
    value += (byte & 0x7f) * factor;
    if (!(byte & 0x80)) return value;
    factor *= 128;
  }
  throw new Error('Invalid xz integer');
}

class FileByteReader {
  constructor(handle, size, capacity = 1 << 18) {
    this.handle = handle;
    this.size = size;
    this.capacity = capacity;
    this.buffer = Buffer.allocUnsafe(capacity);
    this.start = 0;
    this.end = 0;
    this.position = 0;
    this.consumed = 0;
  }

  async fill(count) {
    if (this.end - this.start >= count) return;
    if (count > this.capacity) throw new Error('xz header is too large');
    if (this.start > 0) {
      this.buffer.copy(this.buffer, 0, this.start, this.end);
      this.end -= this.start;
      this.start = 0;
    }
    while (this.end < count && this.position < this.size) {
      const { bytesRead } = await this.handle.read(this.buffer, this.end, this.capacity - this.end, this.position);
      if (!bytesRead) break;
      this.position += bytesRead;
      this.end += bytesRead;
    }
  }

  async readByte() {
    await this.fill(1);
    if (this.end - this.start < 1) return -1;
    this.consumed++;
    return this.buffer[this.start++];
  }

  async readExact(count) {
    if (!count) return Buffer.alloc(0);
    await this.fill(count);
    if (this.end - this.start < count) throw new Error('Truncated xz archive');
    const result = Buffer.from(this.buffer.subarray(this.start, this.start + count));
    this.start += count;
    this.consumed += count;
    return result;
  }
}

class LzmaState {
  constructor() {
    this.lc = 3;
    this.lp = 0;
    this.pb = 2;
    this.allocate();
    this.reset();
  }

  allocate() {
    const literalSize = 0x300 << (this.lc + this.lp);
    this.isMatch = literalSize;
    this.isRep = this.isMatch + NUM_STATES * NUM_POS_STATES_MAX;
    this.isRepG0 = this.isRep + NUM_STATES;
    this.isRepG1 = this.isRepG0 + NUM_STATES;
    this.isRepG2 = this.isRepG1 + NUM_STATES;
    this.isRep0Long = this.isRepG2 + NUM_STATES;
    this.posSlot = this.isRep0Long + NUM_STATES * NUM_POS_STATES_MAX;
    this.specPos = this.posSlot + NUM_LEN_TO_POS_STATES * 64;
    this.align = this.specPos + (128 - 14);
    this.lenCoder = this.align + 16;
    this.repLenCoder = this.lenCoder + 514;
    this.probs = new Uint16Array(this.repLenCoder + 514);
    this.lpMask = (1 << this.lp) - 1;
    this.pbMask = (1 << this.pb) - 1;
  }

  setProps(property) {
    if (property >= 9 * 5 * 5) throw new Error('Invalid LZMA properties');
    const lc = property % 9;
    const lp = Math.floor(property / 9) % 5;
    const pb = Math.floor(property / 45);
    if (lc + lp > 4) throw new Error('Invalid LZMA properties');
    const reallocate = lc !== this.lc || lp !== this.lp;
    this.lc = lc;
    this.lp = lp;
    this.pb = pb;
    if (reallocate) this.allocate();
    else {
      this.lpMask = (1 << lp) - 1;
      this.pbMask = (1 << pb) - 1;
    }
  }

  reset() {
    this.probs.fill(PROB_INIT);
    this.state = 0;
    this.rep0 = 0;
    this.rep1 = 0;
    this.rep2 = 0;
    this.rep3 = 0;
  }
}

function decodeLzmaChunk(lzma, input, output, outStart, outSize, positionBase) {
  if (input.length < 5) throw new Error('Truncated LZMA chunk');
  if (input[0] !== 0) throw new Error('Invalid LZMA range coder');
  let code = ((input[1] << 24) | (input[2] << 16) | (input[3] << 8) | input[4]) >>> 0;
  let range = 0xffffffff;
  let inputPos = 5;

  const probs = lzma.probs;
  const isMatchBase = lzma.isMatch;
  const isRepBase = lzma.isRep;
  const isRepG0Base = lzma.isRepG0;
  const isRepG1Base = lzma.isRepG1;
  const isRepG2Base = lzma.isRepG2;
  const isRep0LongBase = lzma.isRep0Long;
  const posSlotBase = lzma.posSlot;
  const specPosBase = lzma.specPos;
  const alignBase = lzma.align;
  const lenCoderBase = lzma.lenCoder;
  const repLenCoderBase = lzma.repLenCoder;
  const lc = lzma.lc;
  const lpMask = lzma.lpMask;
  const pbMask = lzma.pbMask;

  let state = lzma.state;
  let rep0 = lzma.rep0;
  let rep1 = lzma.rep1;
  let rep2 = lzma.rep2;
  let rep3 = lzma.rep3;

  let writePos = outStart;
  const endPos = outStart + outSize;
  let position = positionBase;

  function decodeBit(index) {
    const probability = probs[index];
    const bound = (range >>> 11) * probability;
    if (code < bound) {
      range = bound;
      probs[index] = probability + ((2048 - probability) >>> 5);
      if (range < TOP_VALUE) {
        range = (range << 8) >>> 0;
        if (inputPos >= input.length) throw new Error('Truncated LZMA chunk');
        code = ((code << 8) | input[inputPos++]) >>> 0;
      }
      return 0;
    }
    range = (range - bound) >>> 0;
    code = (code - bound) >>> 0;
    probs[index] = probability - (probability >>> 5);
    if (range < TOP_VALUE) {
      range = (range << 8) >>> 0;
      if (inputPos >= input.length) throw new Error('Truncated LZMA chunk');
      code = ((code << 8) | input[inputPos++]) >>> 0;
    }
    return 1;
  }

  function decodeDirectBits(bits) {
    let result = 0;
    for (let index = 0; index < bits; index++) {
      range = range >>> 1;
      let bit = 0;
      if (code >= range) {
        code = (code - range) >>> 0;
        bit = 1;
      }
      if (range < TOP_VALUE) {
        range = (range << 8) >>> 0;
        if (inputPos >= input.length) throw new Error('Truncated LZMA chunk');
        code = ((code << 8) | input[inputPos++]) >>> 0;
      }
      result = result * 2 + bit;
    }
    return result;
  }

  function decodeLen(base, posState) {
    if (decodeBit(base) === 0) {
      let model = 1;
      const start = base + 2 + posState * 8;
      for (let index = 0; index < 3; index++) model = (model << 1) | decodeBit(start + model);
      return model - 8;
    }
    if (decodeBit(base + 1) === 0) {
      let model = 1;
      const start = base + 2 + 128 + posState * 8;
      for (let index = 0; index < 3; index++) model = (model << 1) | decodeBit(start + model);
      return 8 + (model - 8);
    }
    let model = 1;
    const start = base + 2 + 256;
    for (let index = 0; index < 8; index++) model = (model << 1) | decodeBit(start + model);
    return 16 + (model - 256);
  }

  function copyMatch(distance, length) {
    if (writePos + length > endPos) throw new Error('LZMA match exceeds chunk size');
    const source = writePos - distance - 1;
    if (source < 0) throw new Error('Invalid LZMA match distance');
    if (distance === 0) {
      output.fill(output[source], writePos, writePos + length);
    } else if (distance + 1 >= length) {
      output.copy(output, writePos, source, source + length);
    } else {
      const period = distance + 1;
      output.copy(output, writePos, source, source + period);
      let copied = period;
      while (copied < length) {
        const step = Math.min(copied, length - copied);
        output.copy(output, writePos + copied, writePos, writePos + step);
        copied += step;
      }
    }
    writePos += length;
    position += length;
  }

  while (writePos < endPos) {
    const posState = position & pbMask;
    if (decodeBit(isMatchBase + (state << 4) + posState) === 0) {
      const previous = writePos > 0 ? output[writePos - 1] : 0;
      const literalBase = (((position & lpMask) << lc) + (previous >>> (8 - lc))) * 0x300;
      let symbol = 1;
      if (state < 7) {
        while (symbol < 0x100) symbol = (symbol << 1) | decodeBit(literalBase + symbol);
      } else {
        let matchByte = output[writePos - rep0 - 1];
        let expected = (matchByte >>> 7) & 1;
        for (;;) {
          const bit = decodeBit(literalBase + ((1 + expected) << 8) + symbol);
          symbol = (symbol << 1) | bit;
          if (bit !== expected) {
            while (symbol < 0x100) symbol = (symbol << 1) | decodeBit(literalBase + symbol);
            break;
          }
          if (symbol >= 0x100) break;
          matchByte = (matchByte << 1) & 0xff;
          expected = (matchByte >>> 7) & 1;
        }
      }
      output[writePos++] = symbol & 0xff;
      position++;
      state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
      continue;
    }

    if (decodeBit(isRepBase + state) === 0) {
      rep3 = rep2;
      rep2 = rep1;
      rep1 = rep0;
      const length = decodeLen(lenCoderBase, posState) + MATCH_MIN_LEN;
      state = state < 7 ? 7 : 10;
      const slot = decodeBitTree(posSlotBase + (Math.min(length - MATCH_MIN_LEN, 3) << 6), 6);
      if (slot < 4) {
        rep0 = slot;
      } else {
        const directBits = (slot >>> 1) - 1;
        rep0 = ((2 | (slot & 1)) << directBits) >>> 0;
        if (slot < 14) {
          rep0 += decodeReverseBitTree(specPosBase + rep0 - slot - 1, directBits);
        } else {
          rep0 += decodeDirectBits(directBits - 4) * 16;
          rep0 += decodeReverseBitTree(alignBase, 4);
        }
      }
      if (rep0 === 0xffffffff) throw new Error('Unexpected LZMA end marker');
      copyMatch(rep0, length);
      continue;
    }

    if (decodeBit(isRepG0Base + state) === 0) {
      if (decodeBit(isRep0LongBase + (state << 4) + posState) === 0) {
        state = state < 7 ? 9 : 11;
        copyMatch(rep0, 1);
        continue;
      }
    } else {
      let distance;
      if (decodeBit(isRepG1Base + state) === 0) distance = rep1;
      else {
        if (decodeBit(isRepG2Base + state) === 0) distance = rep2;
        else {
          distance = rep3;
          rep3 = rep2;
        }
        rep2 = rep1;
      }
      rep1 = rep0;
      rep0 = distance;
    }
    const length = decodeLen(repLenCoderBase, posState) + MATCH_MIN_LEN;
    state = state < 7 ? 8 : 11;
    copyMatch(rep0, length);
  }

  if (writePos !== endPos) throw new Error('LZMA chunk size mismatch');
  lzma.state = state;
  lzma.rep0 = rep0;
  lzma.rep1 = rep1;
  lzma.rep2 = rep2;
  lzma.rep3 = rep3;

  function decodeBitTree(base, bits) {
    let model = 1;
    for (let index = 0; index < bits; index++) model = (model << 1) | decodeBit(base + model);
    return model - (1 << bits);
  }

  function decodeReverseBitTree(base, bits) {
    let model = 1;
    let symbol = 0;
    for (let index = 0; index < bits; index++) {
      const bit = decodeBit(base + model);
      model = (model << 1) | bit;
      symbol |= bit << index;
    }
    return symbol;
  }
}

function compactHistory(buffer, historyLength, chunkSize, dictionarySize) {
  const total = historyLength + chunkSize;
  const retained = Math.min(dictionarySize, total);
  const start = total - retained;
  if (start > 0) buffer.copy(buffer, 0, start, total);
  return retained;
}

async function* decompressXz(file, { onProgress } = {}) {
  const handle = await fsp.open(file, 'r');
  try {
    const { size: fileSize } = await handle.stat();
    const reader = new FileByteReader(handle, fileSize);
    const streamHeader = await reader.readExact(12);
    if (!streamHeader.subarray(0, 6).equals(STREAM_MAGIC)) throw new Error('Not a valid xz archive');
    if (streamHeader[6] !== 0 || (streamHeader[7] & 0xf0) !== 0) throw new Error('Unsupported xz stream flags');
    if (crc32(streamHeader, 6, 8) !== streamHeader.readUInt32LE(8)) throw new Error('Invalid xz stream header checksum');
    const checkType = streamHeader[7];
    if (!Object.hasOwn(CHECK_SIZES, checkType)) throw new Error(`Unsupported xz check type ${checkType}`);
    const checkSize = CHECK_SIZES[checkType];

    let buffer = null;
    let dictionarySize = 0;
    let historyLength = 0;
    let totalOutput = 0;

    for (;;) {
      const headerSizeByte = await reader.readByte();
      if (headerSizeByte < 0) throw new Error('Truncated xz archive');
      if (headerSizeByte === 0) break;
      const headerSize = (headerSizeByte + 1) * 4;
      if (headerSize < 8) throw new Error('Invalid xz block header');
      const blockHeader = Buffer.allocUnsafe(headerSize);
      blockHeader[0] = headerSizeByte;
      (await reader.readExact(headerSize - 1)).copy(blockHeader, 1);
      if (crc32(blockHeader, 0, headerSize - 4) !== blockHeader.readUInt32LE(headerSize - 4)) throw new Error('Invalid xz block header checksum');

      const flags = blockHeader[1];
      if (flags & 0x3c) throw new Error('Unsupported xz block flags');
      const cursor = { index: 2 };
      const limit = headerSize - 4;
      let declaredCompressed = -1;
      let declaredUncompressed = -1;
      if (flags & 0x40) declaredCompressed = readVli(blockHeader, cursor, limit);
      if (flags & 0x80) declaredUncompressed = readVli(blockHeader, cursor, limit);
      const filterCount = (flags & 0x03) + 1;
      if (filterCount !== 1) throw new Error('Unsupported xz filter chain');
      const filterId = readVli(blockHeader, cursor, limit);
      const propertiesSize = readVli(blockHeader, cursor, limit);
      if (filterId !== 0x21) throw new Error(`Unsupported xz filter 0x${filterId.toString(16)}`);
      if (propertiesSize !== 1 || cursor.index >= limit) throw new Error('Invalid LZMA2 filter properties');
      const dictionaryProperty = blockHeader[cursor.index++];
      while (cursor.index < limit) if (blockHeader[cursor.index++] !== 0) throw new Error('Invalid xz block header padding');

      const blockDictionary = lzma2DictionarySize(dictionaryProperty);
      if (blockDictionary > (1 << 30)) throw new Error('LZMA2 dictionary is too large');
      if (!buffer || buffer.length < blockDictionary + MAX_LZMA2_CHUNK) buffer = Buffer.allocUnsafe(blockDictionary + MAX_LZMA2_CHUNK);
      dictionarySize = blockDictionary;
      historyLength = 0;

      let lzma = null;
      let compressedBytes = 0;
      let uncompressedBytes = 0;
      for (;;) {
        const control = await reader.readByte();
        if (control < 0) throw new Error('Truncated xz archive');
        compressedBytes++;
        if (control === 0x00) break;
        if (control === 0x01 || control === 0x02) {
          const sizeField = await reader.readExact(2);
          compressedBytes += 2;
          const size = sizeField.readUInt16BE(0) + 1;
          const data = await reader.readExact(size);
          compressedBytes += size;
          if (control === 0x01) historyLength = 0;
          if (historyLength + size > buffer.length) throw new Error('LZMA2 chunk exceeds dictionary buffer');
          const chunk = Buffer.from(data);
          data.copy(buffer, historyLength);
          uncompressedBytes += size;
          totalOutput += size;
          historyLength = compactHistory(buffer, historyLength, size, dictionarySize);
          yield chunk;
          onProgress?.({ processed: totalOutput });
          continue;
        }
        if (control < 0x80) throw new Error('Invalid LZMA2 control byte');
        const mode = (control >>> 5) - 4;
        const fields = await reader.readExact(4);
        compressedBytes += 4;
        const size = (((control & 0x1f) << 16) | (fields[0] << 8) | fields[1]) + 1;
        const compressedSize = ((fields[2] << 8) | fields[3]) + 1;
        let properties = -1;
        if (mode >= 2) {
          properties = await reader.readByte();
          if (properties < 0) throw new Error('Truncated xz archive');
          compressedBytes++;
        }
        const payload = await reader.readExact(compressedSize);
        compressedBytes += compressedSize;
        if (mode === 3) historyLength = 0;
        if (historyLength + size > buffer.length) throw new Error('LZMA2 chunk exceeds dictionary buffer');
        if (!lzma) lzma = new LzmaState();
        if (mode >= 2) lzma.setProps(properties);
        if (mode >= 1) lzma.reset();
        decodeLzmaChunk(lzma, payload, buffer, historyLength, size, totalOutput);
        const chunk = Buffer.from(buffer.subarray(historyLength, historyLength + size));
        uncompressedBytes += size;
        totalOutput += size;
        historyLength = compactHistory(buffer, historyLength, size, dictionarySize);
        yield chunk;
        onProgress?.({ processed: totalOutput });
      }
      if (declaredCompressed >= 0 && declaredCompressed !== compressedBytes) throw new Error('xz block compressed size mismatch');
      if (declaredUncompressed >= 0 && declaredUncompressed !== uncompressedBytes) throw new Error('xz block uncompressed size mismatch');
      const padding = (4 - (compressedBytes % 4)) % 4;
      for (let index = 0; index < padding; index++) {
        if (await reader.readByte() !== 0) throw new Error('Invalid xz block padding');
      }
      for (let index = 0; index < checkSize; index++) {
        if (await reader.readByte() < 0) throw new Error('Truncated xz archive');
      }
    }

    const indexStart = reader.consumed - 1;
    const records = await readVliFromReader(reader);
    if (records > 1e6) throw new Error('Invalid xz index');
    for (let index = 0; index < records; index++) {
      await readVliFromReader(reader);
      await readVliFromReader(reader);
    }
    const indexLength = reader.consumed - indexStart;
    const indexPadding = (4 - (indexLength % 4)) % 4;
    for (let index = 0; index < indexPadding; index++) {
      if (await reader.readByte() !== 0) throw new Error('Invalid xz index padding');
    }
    await reader.readExact(4);
    const footer = await reader.readExact(12);
    if (footer[10] !== 0x59 || footer[11] !== 0x5a) throw new Error('Invalid xz stream footer');
    if (footer[8] !== streamHeader[6] || footer[9] !== streamHeader[7]) throw new Error('xz stream flags mismatch');
  } finally {
    await handle.close();
  }
}

module.exports = { decompressXz, crc32 };
