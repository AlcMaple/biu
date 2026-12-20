import type { SegmentBase } from "@/service/player-playurl";

export interface DashAudioSegmentBase {
  initializationEnd: number;
  indexStart: number;
  indexEnd: number;
}

const MAX_PREFIX_BYTES = 128 * 1024;

function parseByteRange(value?: string) {
  const match = /^(\d+)-(\d+)$/.exec(value ?? "");
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(end) || start > end) return undefined;
  return { start, end };
}

export function readDashAudioSegmentBase(base?: Partial<SegmentBase>): DashAudioSegmentBase | undefined {
  const init = parseByteRange(base?.Initialization || base?.initialization);
  const index = parseByteRange(base?.indexRange || base?.index_range);
  if (!init || !index || init.start !== 0 || init.end >= index.start || index.end >= MAX_PREFIX_BYTES) return undefined;
  return { initializationEnd: init.end, indexStart: index.start, indexEnd: index.end };
}

interface AudioSegment {
  offset: number;
  endOffset: number;
  startTime: number;
  endTime: number;
  independent: boolean;
}

export function parseDashAudioIndex(bytes: Uint8Array, base: DashAudioSegmentBase, totalSize: number) {
  const indexLength = base.indexEnd + 1 - base.indexStart;
  if (indexLength < 32 || bytes.byteLength < base.indexEnd + 1) return undefined;
  const index = new DataView(bytes.buffer, bytes.byteOffset + base.indexStart, indexLength);
  const boxSize = index.getUint32(0);
  if (boxSize < 32 || boxSize > indexLength || index.getUint32(4) !== 0x73696478) return undefined; // sidx

  const version = index.getUint8(8);
  const timescale = index.getUint32(16);
  const firstReference = version === 0 ? 32 : 40;
  if (version > 1 || !timescale || boxSize < firstReference) return undefined;

  const fieldSize = version === 0 ? 4 : 8;
  const readTimeOrOffset = (at: number) => (version === 0 ? index.getUint32(at) : Number(index.getBigUint64(at)));
  let time = readTimeOrOffset(20);
  // first_offset is relative to the end of the sidx box, even if indexRange contains trailing bytes.
  let offset = base.indexStart + boxSize + readTimeOrOffset(20 + fieldSize);
  const count = index.getUint16(firstReference - 2);
  if (!count || firstReference + count * 12 > boxSize || offset <= base.indexEnd) return undefined;

  const segments: AudioSegment[] = [];
  for (let i = 0; i < count; i += 1) {
    const at = firstReference + i * 12;
    const size = index.getUint32(at);
    const duration = index.getUint32(at + 4);
    const sap = index.getUint32(at + 8);
    const endOffset = offset + size;
    const endTime = time + duration;
    if (!size || size >= 0x80000000 || !duration || endOffset > totalSize || !Number.isSafeInteger(endTime)) {
      return undefined;
    }
    segments.push({
      offset,
      endOffset,
      startTime: time / timescale,
      endTime: endTime / timescale,
      independent: sap >>> 31 === 1 && ((sap >>> 28) & 7) <= 2 && (sap & 0x0fffffff) === 0,
    });
    offset = endOffset;
    time = endTime;
  }
  return segments;
}

export function findDashAudioSeekRange(segments: readonly AudioSegment[], time: number) {
  let offset: number | undefined;
  for (const segment of segments) {
    if (time < segment.startTime) return undefined;
    if (segment.independent) offset = segment.offset;
    if (time < segment.endTime) return offset === undefined ? undefined : { offset, endOffset: segment.endOffset };
  }
  return undefined;
}
