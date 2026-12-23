import type { DGGRS } from "dggal";

import { idToSlot, type TIgeo7CellIds } from "./igeo7Calculations.ts";

import type { TAxisRange } from "@/lib/data/viewWindow.ts";
import type { TViewFootprint } from "@/lib/projection/viewFootprint.ts";
import {
  DggsCompression,
  type TZarrDggsMetadata,
} from "@/lib/types/GlobeTypes.ts";

/**
 * A view window of an IGEO7 level is made of blocks: the cells whose Z7 ids
 * start with the id of one cell this many levels up. A block is 7^4 = 2401
 * cells, contiguous in Z7 order.
 */
// ponytail: a fixed block depth, as for HEALPix. Derive it from the chunk
// length if stores with much larger chunks make single blocks wasteful.
const IGEO7_BLOCK_DEPTH = 4;
// The cells of a block lie within 0.72 block sides of the block's centre
// (measured with DGGAL at levels 6 to 10): the box listing the blocks is grown
// by one side, so that no cell in view is missed.
const DESCENDANT_REACH = 1;
const ID_DIGITS = 20;
const RADIANS = Math.PI / 180;

/** Level of the cells a level's view window is made of. */
export function igeo7BlockLevel(level: number) {
  return level > IGEO7_BLOCK_DEPTH ? level - IGEO7_BLOCK_DEPTH : 0;
}

/** The packed Z7 id of the cell at `slot` (see `idToSlot`). */
export function slotToId(slot: number, level: number) {
  const slotsPerBaseCell = 7 ** level;
  const path =
    level > 0 ? (slot % slotsPerBaseCell).toString(7).padStart(level, "0") : "";
  return (
    (BigInt(Math.floor(slot / slotsPerBaseCell)) << BigInt(3 * ID_DIGITS)) |
    BigInt(`0o${path}${"7".repeat(ID_DIGITS - level)}`)
  );
}

/**
 * The stored cells of a level as ascending runs of slots: `first` and `last`
 * (both included) of each, and the index along the cell dimension of its first
 * value. Undefined where the runs are not ascending or the ids are compacted:
 * such a level is loaded whole.
 */
export type TIgeo7RangeTable = {
  level: number;
  first: Float64Array;
  last: Float64Array;
  offset: Float64Array;
  count: number;
};

export function igeo7RangeTable(
  cellIds: TIgeo7CellIds,
  level: number,
  compression: TZarrDggsMetadata["compression"]
): TIgeo7RangeTable | undefined {
  if (compression === DggsCompression.COMPACTED) {
    return undefined;
  }
  const step = compression === DggsCompression.RANGES ? 2 : 1;
  const runs = Math.floor(cellIds.length / step);
  const first = new Float64Array(runs);
  const last = new Float64Array(runs);
  const offset = new Float64Array(runs);
  let count = 0;
  for (let run = 0; run < runs; run++) {
    first[run] = idToSlot(cellIds[run * step], level);
    last[run] = idToSlot(cellIds[run * step + step - 1], level);
    if (last[run] < first[run] || (run > 0 && first[run] <= last[run - 1])) {
      return undefined;
    }
    offset[run] = count;
    count += last[run] - first[run] + 1;
  }
  return { level, first, last, offset, count };
}

/** First run at or after `from` whose last slot is at least `slot`. */
function firstRunEndingFrom(last: Float64Array, slot: number, from: number) {
  let lo = from;
  let hi = last.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (last[mid] < slot) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * The stored cells of ascending blocks: the indices `[start, end)` of their
 * values along the cell dimension, neighbours merged, and their packed ids as
 * first/last pairs in the same order, for the geometry.
 */
export function igeo7WindowRanges(table: TIgeo7RangeTable, blocks: number[]) {
  const { level, first, last, offset } = table;
  const cellsPerBlock = 7 ** (level - igeo7BlockLevel(level));
  const valueRanges: TAxisRange[] = [];
  const ids: bigint[] = [];
  let run = 0;
  for (const block of blocks) {
    const blockStart = block * cellsPerBlock;
    const blockLast = blockStart + cellsPerBlock - 1;
    run = firstRunEndingFrom(last, blockStart, run);
    for (; run < first.length && first[run] <= blockLast; run++) {
      const start = first[run] > blockStart ? first[run] : blockStart;
      const end = last[run] < blockLast ? last[run] : blockLast;
      const valueStart = offset[run] + start - first[run];
      const previous = valueRanges[valueRanges.length - 1];
      if (previous?.end === valueStart) {
        previous.end += end - start + 1;
      } else {
        valueRanges.push({
          start: valueStart,
          end: valueStart + end - start + 1,
        });
      }
      ids.push(slotToId(start, level), slotToId(end, level));
      if (last[run] > blockLast) {
        // the run goes on into a later block
        break;
      }
    }
  }
  return { valueRanges, cellIds: BigUint64Array.from(ids) };
}

function normalizeLon(lon: number) {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** Slot of a DGGAL zone: its text id is two decimals, then a digit a level. */
function zoneSlot(dggrs: DGGRS, zone: bigint, level: number) {
  const text = dggrs.getZoneTextID(zone);
  return (
    Number(text.slice(0, 2)) * 7 ** level +
    (level > 0 ? parseInt(text.slice(2), 7) : 0)
  );
}

/** The lon/lat boxes, in radians, of a box that may cross the antimeridian. */
function lonLatBoxes(west: number, span: number, south: number, north: number) {
  const box = (lonMin: number, lonMax: number) => ({
    ll: { lat: south * RADIANS, lon: lonMin * RADIANS },
    ur: { lat: north * RADIANS, lon: lonMax * RADIANS },
  });
  if (span >= 360) {
    return [box(-180, 180)];
  }
  const start = normalizeLon(west);
  return start + span > 180
    ? [box(start, 180), box(-180, start + span - 360)]
    : [box(start, start + span)];
}

/**
 * The blocks of a level that a view footprint touches, grown by `margin` (a
 * fraction of the footprint's size) on every side, nearest the point below
 * the camera first. A footprint of more than `maxBlocks` is `cut` to those
 * nearest that point.
 */
// eslint-disable-next-line max-lines-per-function
function footprintBlocks(
  dggrs: DGGRS,
  level: number,
  footprint: TViewFootprint,
  margin: number,
  maxBlocks: number
) {
  const blockLevel = igeo7BlockLevel(level);
  // side of a cell of the block level, from the mean area, in degrees
  const side = Math.sqrt((4 * Math.PI) / (10 * 7 ** blockLevel + 2)) / RADIANS;
  const latMargin = (footprint.latMax - footprint.latMin) * margin;
  let south = Math.max(footprint.latMin - latMargin, -90);
  let north = Math.min(footprint.latMax + latMargin, 90);
  let span = Math.min(footprint.lonSpan * (1 + 2 * margin), 360);
  let west = footprint.lonStart - (span - footprint.lonSpan) / 2;
  // blocks the box holds, by area
  const estimate =
    (span * (Math.sin(north * RADIANS) - Math.sin(south * RADIANS))) /
    RADIANS /
    side ** 2;
  let cut = estimate > maxBlocks;
  if (cut) {
    // Over the budget, list only a square around the point below the camera,
    // wide enough to hold the circle of the budget's nearest blocks.
    const half = 0.6 * Math.sqrt(maxBlocks) * side;
    const edge = Math.abs(footprint.centreLat) + half;
    south = Math.max(footprint.centreLat - half, -90);
    north = Math.min(footprint.centreLat + half, 90);
    span =
      edge < 90 ? Math.min((2 * half) / Math.cos(edge * RADIANS), 360) : 360;
    west = footprint.centreLon - span / 2;
  }
  const reach = DESCENDANT_REACH * side;
  south = Math.max(south - reach, -90);
  north = Math.min(north + reach, 90);
  const edge = Math.max(Math.abs(south), Math.abs(north));
  const lonReach = edge < 89 ? reach / Math.cos(edge * RADIANS) : 360;
  const zones = new Map<number, bigint>();
  for (const box of lonLatBoxes(
    west - lonReach,
    span + 2 * lonReach,
    south,
    north
  )) {
    for (const zone of dggrs.listZones(blockLevel, box)) {
      zones.set(zoneSlot(dggrs, zone, blockLevel), zone);
    }
  }
  const lat = footprint.centreLat * RADIANS;
  const lon = footprint.centreLon * RADIANS;
  // minus the cosine of the great-circle distance to the centre
  const distance = new Map<number, number>();
  for (const [block, zone] of zones) {
    const centre = dggrs.getZoneWGS84Centroid(zone);
    distance.set(
      block,
      -(
        Math.sin(centre.lat) * Math.sin(lat) +
        Math.cos(centre.lat) * Math.cos(lat) * Math.cos(centre.lon - lon)
      )
    );
  }
  const blocks = [...zones.keys()].sort(
    (a, b) => distance.get(a)! - distance.get(b)!
  );
  cut ||= blocks.length > maxBlocks;
  return { blocks: blocks.slice(0, maxBlocks), cut };
}

/**
 * Blocks of a level to load for a view footprint, ascending: those the
 * footprint touches and then, as far as `maxBlocks` allows, those within
 * `margin` (a fraction of the footprint's size) of it. A footprint of more
 * than `maxBlocks` gives those nearest the point below the camera.
 */
export function igeo7ViewBlocks(
  dggrs: DGGRS,
  level: number,
  footprint: TViewFootprint,
  margin = 0,
  maxBlocks = Infinity
) {
  const view = footprintBlocks(dggrs, level, footprint, 0, maxBlocks);
  let blocks = view.blocks;
  if (!view.cut && margin > 0) {
    const inView = new Set(blocks);
    blocks = blocks.concat(
      footprintBlocks(dggrs, level, footprint, margin, maxBlocks)
        .blocks.filter((block) => !inView.has(block))
        .slice(0, maxBlocks - blocks.length)
    );
  }
  return blocks.sort((a, b) => a - b);
}

/**
 * The blocks a view cannot do without: every block its footprint touches,
 * or the nearest half of `maxBlocks` when it touches more, so that such a
 * view does not reload on every move. A window `igeo7ViewBlocks` just loaded
 * for the same view always holds them.
 */
export function igeo7NeededBlocks(
  dggrs: DGGRS,
  level: number,
  footprint: TViewFootprint,
  maxBlocks = Infinity
) {
  const view = footprintBlocks(dggrs, level, footprint, 0, maxBlocks);
  return view.cut
    ? view.blocks.slice(0, Math.floor(maxBlocks / 2))
    : view.blocks;
}

let dggrsPromise: Promise<DGGRS> | undefined;

/** IGEO7 in DGGAL, loaded with its WebAssembly module on first use. */
export function loadIgeo7Dggrs() {
  dggrsPromise ??= import("dggal").then(async ({ DGGAL }) =>
    (await DGGAL.init()).createDGGRS("ISEA7H_Z7")
  );
  return dggrsPromise;
}
