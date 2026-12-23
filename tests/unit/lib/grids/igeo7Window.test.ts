import { DGGAL } from "dggal";
import { expect, it } from "vitest";

import {
  averageCells,
  buildIgeo7Grid,
  getIgeo7Cells,
  idToSlot,
} from "@/lib/grids/igeo7Calculations.ts";
import {
  igeo7NeededBlocks,
  igeo7RangeTable,
  igeo7ViewBlocks,
  igeo7WindowRanges,
  loadIgeo7Dggrs,
  slotToId,
} from "@/lib/grids/igeo7Window.ts";
import type { TViewFootprint } from "@/lib/projection/viewFootprint.ts";
import { DggsCompression } from "@/lib/types/GlobeTypes.ts";

const { RANGES } = DggsCompression;
const RADIANS = Math.PI / 180;

it.each([0, 3, 10, 17])("packs slots back into Z7 ids at level %i", (level) => {
  for (const slot of [0, 1, 7 ** level, 12 * 7 ** level - 1]) {
    expect(idToSlot(slotToId(slot, level), level)).toBe(slot);
  }
  expect(slotToId(0, 3)).toBe(0x0007ffffffffffffn);
});

it("reads ascending ranges and refuses others", () => {
  const ids = (slots: number[]) =>
    BigUint64Array.from(slots, (slot) => slotToId(slot, 5));
  const table = igeo7RangeTable(ids([10, 19, 30, 30, 40, 44]), 5, RANGES)!;
  expect(Array.from(table.offset)).toEqual([0, 10, 11]);
  expect(table.count).toBe(16);
  expect(igeo7RangeTable(ids([30, 39, 10, 19]), 5, RANGES)).toBeUndefined();
  expect(igeo7RangeTable(ids([10, 19, 15, 25]), 5, RANGES)).toBeUndefined();
  expect(igeo7RangeTable(ids([1, 2]), 5, "compacted")).toBeUndefined();
});

it("cuts the stored runs to the blocks, in storage order", () => {
  // level 5 blocks are the 7 cells below one level-4 cell (block level 1)
  const level = 5;
  const cellsPerBlock = 7 ** 4;
  const runs = [
    [cellsPerBlock - 3, cellsPerBlock + 4], // crosses into block 1
    [3 * cellsPerBlock + 10, 3 * cellsPerBlock + 19],
  ];
  const cellIds = BigUint64Array.from(runs.flat(), (slot) =>
    slotToId(slot, level)
  );
  const table = igeo7RangeTable(cellIds, level, RANGES)!;

  const window = igeo7WindowRanges(table, [0, 1, 3]);
  // the first run spans blocks 0 and 1: two id pairs, one value range
  expect(window.valueRanges).toEqual([{ start: 0, end: 18 }]);
  expect(getIgeo7Cells(window.cellIds, level, RANGES).valueCells).toHaveLength(
    18
  );

  const partial = igeo7WindowRanges(table, [1, 3]);
  expect(partial.valueRanges).toEqual([{ start: 3, end: 18 }]);
  expect(Array.from(partial.cellIds, (id) => idToSlot(id, level))).toEqual([
    cellsPerBlock,
    cellsPerBlock + 4,
    ...runs[1],
  ]);
  expect(igeo7WindowRanges(table, [2]).valueRanges).toEqual([]);
});

it("builds an empty grid for a window without stored cells", async () => {
  const cells = getIgeo7Cells(new BigUint64Array(0), 12, RANGES);
  const grid = await buildIgeo7Grid(cells);

  expect(grid.vertices).toHaveLength(0);
  expect(averageCells(new Float32Array(0), cells.valueCells, 0)).toHaveLength(
    0
  );
});

type TDggrs = Awaited<ReturnType<typeof loadIgeo7Dggrs>>;

function footprint(
  lonStart: number,
  lonSpan: number,
  latMin: number,
  latMax: number
): TViewFootprint {
  return {
    lonStart,
    lonSpan,
    latMin,
    latMax,
    centreLat: (latMin + latMax) / 2,
    centreLon: lonStart + lonSpan / 2,
  };
}

/** Slot of a DGGAL zone of `level`. */
function slotOf(dggrs: TDggrs, zone: bigint, level: number) {
  const text = dggrs.getZoneTextID(zone);
  return Number(text.slice(0, 2)) * 7 ** level + parseInt(text.slice(2), 7);
}

/** The DGGAL zone of a slot of `level`. */
function zoneOf(dggrs: TDggrs, slot: number, level: number) {
  return dggrs.getZoneFromTextID(
    String(Math.floor(slot / 7 ** level)).padStart(2, "0") +
      (slot % 7 ** level).toString(7).padStart(level, "0")
  );
}

it("lists the block of a cell whose centre is in view, however far out it lies", async () => {
  const dggrs = await loadIgeo7Dggrs();
  const level = 8;
  const depth = 4;
  // the cells of a sample spread over the globe that lie farthest from the
  // centre of their block, beyond its outline
  const cells: { slot: number; lat: number; lon: number; away: number }[] = [];
  for (let k = 0; k < 5000; k++) {
    const slot = (k * 8_022_437) % (12 * 7 ** level);
    const zone = zoneOf(dggrs, slot, level);
    if (zone !== DGGAL.nullZone) {
      const { lat, lon } = dggrs.getZoneWGS84Centroid(zone);
      const block = dggrs.getZoneWGS84Centroid(
        zoneOf(dggrs, Math.floor(slot / 7 ** depth), level - depth)
      );
      const away = Math.hypot(
        lat - block.lat,
        (lon - block.lon) * Math.cos(lat)
      );
      cells.push({ slot, lat, lon, away });
    }
  }
  cells.sort((a, b) => b.away - a.away);
  const half = 0.001;
  for (const { slot, lat, lon } of cells.slice(0, 150)) {
    const view = footprint(
      lon / RADIANS - half,
      2 * half,
      lat / RADIANS - half,
      lat / RADIANS + half
    );
    expect(igeo7ViewBlocks(dggrs, level, view)).toContain(
      Math.floor(slot / 7 ** depth)
    );
  }
}, 30_000);

it("lists the blocks on both sides of the antimeridian", async () => {
  const dggrs = await loadIgeo7Dggrs();
  const level = 8;
  // blocks are about 1.3 degrees across: test cells farther from the line
  const blocks = igeo7ViewBlocks(dggrs, level, footprint(178, 4, -16, -15.6));
  for (const [west, east] of [
    [178.2, 178.6],
    [-178.6, -178.2],
  ]) {
    const zones = dggrs.listZones(level, {
      ll: { lat: -15.9 * RADIANS, lon: west * RADIANS },
      ur: { lat: -15.7 * RADIANS, lon: east * RADIANS },
    });
    expect(zones.length).toBeGreaterThan(0);
    for (const zone of zones) {
      expect(blocks).toContain(Math.floor(slotOf(dggrs, zone, level) / 7 ** 4));
    }
  }
});

it("keeps the nearest blocks of a view over the budget", async () => {
  const dggrs = await loadIgeo7Dggrs();
  const view = footprint(10, 40, 40, 70);

  const blocks = igeo7ViewBlocks(dggrs, 9, view, 0.5, 50);
  const needed = igeo7NeededBlocks(dggrs, 9, view, 50);

  expect(blocks).toHaveLength(50);
  expect(needed).toHaveLength(25);
  expect(needed.every((block) => blocks.includes(block))).toBe(true);
  const below = dggrs.getZoneFromWGS84Centroid(5, {
    lat: view.centreLat * RADIANS,
    lon: view.centreLon * RADIANS,
  });
  expect(blocks).toContain(slotOf(dggrs, below, 5));
});
