import { describe, expect, it } from "vitest";

import { EARTH_RADIUS_METERS } from "@/lib/camera/cameraSettings.ts";
import {
  DEFAULT_HYSTERESIS_STEPS,
  DEFAULT_MIN_DEVICE_PIXELS_PER_CELL,
  selectFinestLevel,
  selectLevel,
} from "@/lib/data/levels.ts";

// IGEO7 level L: 10 · 7^L + 2 cells of near-equal area, √7 finer per level.
function igeo7Resolution(level: number) {
  return EARTH_RADIUS_METERS * Math.sqrt((4 * Math.PI) / (10 * 7 ** level + 2));
}

// finest first, as discovered from `multiscales`: levels 11 to 7 of a
// regional pyramid (without a count, a level is assumed to cover the globe)
const LEVELS = [11, 10, 9, 8, 7].map((level) => ({
  resolution: igeo7Resolution(level),
  cellCount: 1000,
}));
const RES = LEVELS.map(({ resolution }) => resolution);

/** Ground metres per device pixel at which level `index` spans `pixels`. */
function scaleAt(index: number, pixels: number) {
  return RES[index] / pixels;
}

describe("selectFinestLevel", () => {
  it("picks the finest level whose cells reach the minimum size", () => {
    expect(DEFAULT_MIN_DEVICE_PIXELS_PER_CELL).toBe(6);
    expect(selectFinestLevel(scaleAt(1, 6.5), LEVELS, 4)).toBe(1);
    // level 0 only 5.9 px: the next coarser
    expect(selectFinestLevel(scaleAt(0, 5.9), LEVELS, 4)).toBe(1);
    expect(selectFinestLevel(scaleAt(0, 40), LEVELS, 4)).toBe(0);
    // every level below the minimum: the coarsest
    expect(selectFinestLevel(scaleAt(4, 2), LEVELS, 0)).toBe(4);
  });

  it("does not depend on the order of the levels", () => {
    const reversed = [...LEVELS].reverse();
    expect(selectFinestLevel(scaleAt(0, 5.9), reversed, 0)).toBe(3);
  });

  it("keeps the active level within a quarter of a step", () => {
    expect(DEFAULT_HYSTERESIS_STEPS).toBe(0.25);
    // level 0 at 6.6 px, 0.14 octaves above 6 (a quarter step is 0.35)
    expect(selectFinestLevel(scaleAt(0, 6.6), LEVELS, 1)).toBe(1);
    expect(selectFinestLevel(scaleAt(0, 8.5), LEVELS, 1)).toBe(0);
    // level 0 at 5.2 px, 0.21 octaves below 6
    expect(selectFinestLevel(scaleAt(0, 5.2), LEVELS, 0)).toBe(0);
    expect(selectFinestLevel(scaleAt(0, 4.5), LEVELS, 0)).toBe(1);
  });

  it("skips levels over the cell cap, and falls back to the coarsest", () => {
    const counted = LEVELS.map((level, index) => ({
      ...level,
      cellCount: 10 ** (6 - index),
    }));
    const options = { maxCells: 200_000 };
    expect(selectFinestLevel(scaleAt(0, 40), counted, 4, options)).toBe(1);
    expect(selectFinestLevel(scaleAt(0, 40), counted, 4, { maxCells: 1 })).toBe(
      4
    );
  });

  it("leaves levels without a resolution alone", () => {
    const partial = [LEVELS[0], { cellCount: 1000 }];
    expect(selectFinestLevel(1, partial, 1)).toBe(1);
    expect(selectFinestLevel(1, LEVELS.slice(0, 1), 0)).toBe(0);
  });

  it("shows one level finer than the nearest-size rule on a 2x screen", () => {
    const metersPerCssPixel = scaleAt(2, 16);
    expect(selectLevel(metersPerCssPixel, LEVELS, 2)).toBe(2);
    expect(selectFinestLevel(metersPerCssPixel / 2, LEVELS, 2)).toBe(1);
  });
});
