<script lang="ts" setup>
import { storeToRefs } from "pinia";
import * as THREE from "three";
import { computed, onBeforeMount, onBeforeUnmount } from "vue";
import * as zarr from "zarrita";

import { useGridHoverLookup } from "./composables/gridHoverUtils.ts";
import { useGridDataLoader } from "./composables/useGridDataLoader.ts";
import { useIrregularStreamlines } from "./composables/useIrregularStreamlines.ts";
import { useScalarFieldCache } from "./composables/useScalarFieldCache.ts";
import { useSharedGridLogic } from "./composables/useSharedGridLogic.ts";

import { buildDimensionRangesAndIndices } from "@/lib/data/dimensionHandling.ts";
import { DGGS_NAMES } from "@/lib/data/gridTypeDetector.ts";
import {
  coarsestLevel,
  coarsestLevelOf,
  currentLevel,
  DEFAULT_MAX_VIEW_CELLS,
} from "@/lib/data/levels.ts";
import {
  getTriangularMesh,
  loadTriangularMesh,
  type TTriangularMesh,
} from "@/lib/data/triangularMesh.ts";
import {
  castDataVarToFloat32,
  decodeVariableDataAndGetBounds,
} from "@/lib/data/variableDecoding.ts";
import type { TVectorMagnitudeData } from "@/lib/data/vectorMagnitude.ts";
import type { TAxisRange } from "@/lib/data/viewWindow.ts";
import { ZarrDataManager } from "@/lib/data/ZarrDataManager.ts";
import {
  getGridVariableData,
  terminateGridDataWorker,
} from "@/lib/grids/gridDataWorkerClient.ts";
import type {
  TGridDataValueBatch,
  TGridPositionBatch,
} from "@/lib/grids/gridWorkerTypes.ts";
import {
  assertSupportedIgeo7,
  type TIgeo7CellIds,
} from "@/lib/grids/igeo7Calculations.ts";
import {
  igeo7BlockLevel,
  igeo7NeededBlocks,
  igeo7RangeTable,
  igeo7ViewBlocks,
  igeo7WindowRanges,
  loadIgeo7Dggrs,
  type TIgeo7RangeTable,
} from "@/lib/grids/igeo7Window.ts";
import { createSerializedGeoSampleIndex } from "@/lib/grids/serializedGeoSampleIndex.ts";
import {
  buildIgeo7Geometry,
  buildTriangularData,
  buildTriangularGeometry,
  terminateTriangularWorker,
} from "@/lib/grids/triangularWorkerClient.ts";
import {
  createTriangleWrapProjectionGeometry,
  createWrappedProjectionMesh,
  updateProjectionMeshes,
} from "@/lib/projection/projectionEdgeQuality.ts";
import { makeInvertableGpuMeshMaterial } from "@/lib/shaders/gridShaders.ts";
import {
  DggsCompression,
  type TDimensionRange,
  type TSources,
  type TZarrDggsMetadata,
} from "@/lib/types/GlobeTypes.ts";
import { useUrlParameterStore } from "@/store/paramStore.ts";
import { useGlobeControlStore } from "@/store/store.ts";
import { useLog } from "@/ui/common/useLog.ts";
import { useToast } from "@/ui/common/useToast.ts";

const props = defineProps<{ datasources?: TSources }>();

const store = useGlobeControlStore();
const { logError } = useLog();
const { addToast } = useToast();
const { dimSlidersValues, varnameSelector, colormap, invertColormap, varinfo } =
  storeToRefs(store);
const urlParameterStore = useUrlParameterStore();
const { paramDimIndices, paramDimMinBounds, paramDimMaxBounds } =
  storeToRefs(urlParameterStore);

const BATCH_SIZE = 3000000;
let meshes: THREE.Mesh[] = [];
// On screen until the meshes replacing them have their data.
let staleMeshes: THREE.Mesh[] = [];
let triangularMesh: TTriangularMesh | null = null;

// Grow the view window by this fraction of the view on every side.
const VIEW_WINDOW_MARGIN = 0.5;
// The selected IGEO7 level's cell ids and, in a pyramid, its stored runs.
let igeo7Level:
  | {
      key: string;
      cellIds: TIgeo7CellIds;
      table: TIgeo7RangeTable | undefined;
    }
  | undefined;
let igeo7Dggrs: Awaited<ReturnType<typeof loadIgeo7Dggrs>> | undefined;
// The blocks of the IGEO7 level loaded by view and the indices along the
// cell dimension they read; undefined where the level is loaded whole.
let loadedBlocks: number[] | undefined;
let loadedValueRanges: TAxisRange[] | undefined;

const {
  getScene,
  redraw,
  makeSnapshot,
  toggleRotate,
  applyCameraPreset,
  fitCameraToDataset,
  fetchDimensionDetails,
  getDataVar,
  updateColormap,
  projectionHelper,
  isSceneInMotion,
  onProjectionChange,
  onMotionStateChange,
  onColormapChange,
  registerAnimationCallback,
  canvas,
  box,
  updateHistogram,
  hoveredGeoPoint,
} = useSharedGridLogic();

const { setHoverLookupFromIndex, clearHoverLookup } =
  useGridHoverLookup(hoveredGeoPoint);

onColormapChange(() => updateColormap(meshes));
onProjectionChange(updateMeshProjectionUniforms);
onMotionStateChange(updateMeshProjectionUniforms);

const scalarCache = useScalarFieldCache({
  updateHistogram,
  updateColormap: () => updateColormap(meshes),
  redraw,
});

const streamlines = useIrregularStreamlines({
  getDatasources: () => props.datasources,
  getPreferredVariable: () => varnameSelector.value,
  getDataVar,
  getScene,
  redraw,
  projectionHelper,
  onProjectionChange,
  registerAnimationCallback,
  showMagnitude,
  restoreScalar: scalarCache.restoreScalar,
});

async function showMagnitude(scalar: TVectorMagnitudeData) {
  await scalarCache.showMagnitude(scalar, async () => {
    const batches: TGridDataValueBatch[] = [];
    const result = await buildTriangularData(
      { data: scalar.data, batchSize: BATCH_SIZE },
      {
        onMetadata: () => undefined,
        onBatch: (batch) => {
          if (!("positionValues" in batch)) {
            batches.push(batch);
          }
        },
      }
    );
    const hoverIndex = createSerializedGeoSampleIndex(result.hoverIndexData);
    return () => {
      showMeshes();
      batches.forEach(updateDataBatch);
      setHoverLookupFromIndex(hoverIndex, NaN, NaN);
    };
  });
}

function updateMeshProjectionUniforms() {
  updateProjectionMeshes([...staleMeshes, ...meshes], {
    redraw,
    projectionHelper: projectionHelper.value,
    isSceneInMotion: isSceneInMotion.value,
  });
}

const colormapMaterial = computed(() => {
  const material = makeInvertableGpuMeshMaterial(
    colormap.value,
    invertColormap.value
  );
  material.uniforms.useTriangleWrapCull.value = 1;
  return material;
});

const gridsource = computed(() =>
  props.datasources ? currentLevel(props.datasources).grid : undefined
);

const { datasourceUpdate } = useGridDataLoader({
  getDatasources: () => props.datasources,
  getDataVar,
  fetchAndRenderData,
  scalarCache,
  clearHoverLookup,
  prepareDatasource: fetchGrid,
  canLoadByView: () => igeo7Level?.table !== undefined,
  viewWindowStale,
  updateColormap: () => updateColormap(meshes),
  refreshStreamlines: streamlines.refresh,
  suspendStreamlines: streamlines.suspend,
});

function cleanupMeshes(list = meshes) {
  for (const mesh of list) {
    getScene()?.remove(mesh);
    mesh.geometry.dispose();
    if (mesh.material instanceof THREE.Material) {
      mesh.material.dispose();
    }
  }
  list.length = 0;
}

/** Keep the meshes on screen while their replacement is built. */
function retireMeshes() {
  if (staleMeshes.length > 0) {
    // the meshes built last were never shown
    cleanupMeshes();
  } else {
    staleMeshes = meshes;
  }
  meshes = [];
}

/** Show the meshes that replace the retired ones. */
function showMeshes() {
  if (staleMeshes.length === 0) {
    return;
  }
  cleanupMeshes(staleMeshes);
  for (const mesh of meshes) {
    getScene()?.add(mesh);
  }
}

function updateGeometryBatch(batch: TGridPositionBatch) {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.BufferAttribute(batch.positionValues, 3)
  );
  geometry.setAttribute(
    "latLon",
    new THREE.BufferAttribute(batch.latLonValues, 2)
  );
  geometry.computeBoundingSphere();
  const mesh = createWrappedProjectionMesh(
    createTriangleWrapProjectionGeometry(geometry),
    colormapMaterial.value,
    projectionHelper.value.type
  );
  mesh.frustumCulled = false;
  meshes[batch.batchIndex] = mesh;
  if (staleMeshes.length === 0) {
    getScene()?.add(mesh);
  }
}

function updateDataBatch(batch: TGridDataValueBatch) {
  const mesh = meshes[batch.batchIndex];
  if (!mesh) {
    throw new Error(`Missing triangular mesh batch ${batch.batchIndex}.`);
  }
  const dataAttribute = mesh.geometry.getAttribute("data_value");
  if (dataAttribute) {
    if (dataAttribute.count !== batch.dataValues.length) {
      throw new Error(
        `Triangular mesh batch ${batch.batchIndex} size changed.`
      );
    }
    dataAttribute.array.set(batch.dataValues);
    dataAttribute.needsUpdate = true;
    return;
  }
  // Keep the cached batch immutable when later displays update this attribute.
  mesh.geometry.setAttribute(
    "data_value",
    new THREE.BufferAttribute(batch.dataValues.slice(), 1)
  );
}

function fetchGridArray(variable: string) {
  return getGridVariableData({
    source: gridsource.value!,
    variable: ZarrDataManager.resolveVariablePath(
      varnameSelector.value,
      variable
    ),
    format: props.datasources!.zarr_format,
    selection: [],
  });
}

async function fetchGridGeometry() {
  triangularMesh = await getTriangularMesh(
    props.datasources!,
    varnameSelector.value
  ).catch(() => null);
  if (triangularMesh) {
    return loadTriangularMesh(triangularMesh);
  }
  const [vertexOfCell, vertexX, vertexY, vertexZ] = await Promise.all([
    fetchGridArray("vertex_of_cell"),
    fetchGridArray("cartesian_x_vertices"),
    fetchGridArray("cartesian_y_vertices"),
    fetchGridArray("cartesian_z_vertices"),
  ]);
  return {
    vertexOfCell: vertexOfCell as Int32Array,
    vertexX: vertexX as Float32Array | Float64Array,
    vertexY: vertexY as Float32Array | Float64Array,
    vertexZ: vertexZ as Float32Array | Float64Array,
  };
}

/**
 * Whether the selected IGEO7 level is loaded by view: as for HEALPix, a large
 * level of a pyramid other than the coarsest, unless streamlines, volumes or
 * "Load whole level" read it whole.
 */
// ponytail: unlike HEALPix, no coarsest level is drawn beneath the window, so
// the globe beyond it stays empty until the window follows the view. Draw the
// coarsest level as a backdrop if that gap shows.
function loadsByView() {
  const sources = props.datasources!;
  const table = igeo7Level?.table;
  return (
    table !== undefined &&
    (sources.selectedLevel ?? 0) !== coarsestLevel(sources.levels) &&
    table.count > DEFAULT_MAX_VIEW_CELLS &&
    !store.levelWhole &&
    !store.isStreamlineLayerEnabled() &&
    !store.isVolumeLayerEnabled()
  );
}

/** Blocks the view window of an IGEO7 level may hold. */
function blockBudget(level: number) {
  return Math.floor(
    DEFAULT_MAX_VIEW_CELLS / 7 ** (level - igeo7BlockLevel(level))
  );
}

function viewWindowStale() {
  if (!loadsByView()) {
    return loadedBlocks !== undefined;
  }
  if (loadedBlocks === undefined) {
    return true;
  }
  if (!store.viewFootprint) {
    return false;
  }
  const { level } = igeo7Level!.table!;
  const loaded = new Set(loadedBlocks);
  return igeo7NeededBlocks(
    igeo7Dggrs!,
    level,
    store.viewFootprint,
    blockBudget(level)
  ).some((block) => !loaded.has(block));
}

/**
 * The cells of the selected IGEO7 level to draw: all of them, or those of
 * the blocks in view where the level is loaded by view.
 */
async function fetchIgeo7Cells(metadata: TZarrDggsMetadata) {
  assertSupportedIgeo7(metadata);
  if (!metadata.coordinate) {
    throw new Error("The IGEO7 grid has no cell id coordinate.");
  }
  const sources = props.datasources!;
  const { refinement_level: level, compression } = metadata;
  const key = `${sources.selectedLevel ?? 0}:${metadata.coordinate}`;
  let selected = igeo7Level?.key === key ? igeo7Level : undefined;
  if (!selected) {
    const cellIds = (await fetchGridArray(
      metadata.coordinate
    )) as TIgeo7CellIds;
    const inPyramid =
      coarsestLevelOf(sources.levels, varnameSelector.value) !== undefined;
    const table = inPyramid
      ? igeo7RangeTable(cellIds, level, compression)
      : undefined;
    if (table) {
      igeo7Dggrs ??= await loadIgeo7Dggrs();
    }
    selected = { key, cellIds, table };
  }
  // Nothing below waits: a view change in between never sees half of two
  // levels.
  igeo7Level = selected;
  // Before the first frame there is no footprint: load nothing until there is.
  loadedBlocks = !loadsByView()
    ? undefined
    : store.viewFootprint
      ? igeo7ViewBlocks(
          igeo7Dggrs!,
          level,
          store.viewFootprint,
          VIEW_WINDOW_MARGIN,
          blockBudget(level)
        )
      : [];
  if (!loadedBlocks) {
    loadedValueRanges = undefined;
    return { cellIds: selected.cellIds, level, compression };
  }
  const window = igeo7WindowRanges(selected.table!, loadedBlocks);
  loadedValueRanges = window.valueRanges;
  return {
    cellIds: window.cellIds,
    level,
    compression: DggsCompression.RANGES,
  };
}

async function fetchGrid() {
  try {
    const dggs = await ZarrDataManager.getDggsMetadata(
      props.datasources!,
      varnameSelector.value
    );
    const geometry =
      dggs?.name === DGGS_NAMES.IGEO7
        ? await fetchIgeo7Cells(dggs)
        : await fetchGridGeometry();
    retireMeshes();
    const helper = projectionHelper.value;
    const options = {
      batchSize: BATCH_SIZE,
      projectionType: helper.type,
      projectionCenter: { lat: helper.center.lat, lon: helper.center.lon },
    };
    const callbacks = {
      onMetadata: () => undefined,
      onBatch: (batch: TGridPositionBatch | TGridDataValueBatch) => {
        if ("positionValues" in batch) {
          updateGeometryBatch(batch);
        }
      },
    };
    if ("cellIds" in geometry) {
      await buildIgeo7Geometry(
        { ...geometry, ...options },
        {
          ...callbacks,
          onMetadata: ({ level }) => {
            if (level !== geometry.level) {
              addToast("Grid shown at a coarser level", {
                detail: `Level ${geometry.level} has too many cells to display. Values are averaged to level ${level}.`,
                duration: 8000,
              });
            }
          },
        }
      );
    } else {
      await buildTriangularGeometry({ ...geometry, ...options }, callbacks);
    }
    updateMeshProjectionUniforms();
    fitCameraToDataset(meshes);
    redraw();
  } catch (error) {
    logError(error, "Could not fetch grid");
  }
}

async function getDimensionValues(
  dimensionRanges: TDimensionRange[],
  indices: (number | zarr.Slice | null)[]
) {
  return await fetchDimensionDetails(
    varnameSelector.value,
    props.datasources!,
    dimensionRanges,
    indices
  );
}

async function buildDimensionConfig(
  datavar: zarr.Array<zarr.DataType, zarr.AsyncReadable>
) {
  const dimensionNames = await ZarrDataManager.getDimensionNames(
    props.datasources!,
    varnameSelector.value
  );
  return {
    ...buildDimensionRangesAndIndices(
      datavar,
      dimensionNames,
      paramDimIndices.value,
      paramDimMinBounds.value,
      paramDimMaxBounds.value,
      dimSlidersValues.value.length > 0 ? dimSlidersValues.value : null,
      [
        triangularMesh
          ? dimensionNames.indexOf(triangularMesh.spatialDimension)
          : datavar.shape.length - 1,
      ],
      varinfo.value?.dimRanges
    ),
    dimensionNames,
  };
}

function fetchVariableData(selection: (number | null | zarr.Slice)[]) {
  return getGridVariableData({
    source: ZarrDataManager.getDatasetSource(
      props.datasources!,
      varnameSelector.value
    ),
    variable: varnameSelector.value,
    format: props.datasources!.zarr_format,
    selection,
  });
}

/** The values of the cells drawn: those of the view window, or all. */
async function fetchPlotData(selection: (number | null | zarr.Slice)[]) {
  if (!loadedValueRanges) {
    return castDataVarToFloat32(await fetchVariableData(selection));
  }
  const parts = await Promise.all(
    loadedValueRanges.map(async ({ start, end }) => {
      const part = selection.slice();
      part[part.length - 1] = zarr.slice(start, end);
      return castDataVarToFloat32(await fetchVariableData(part));
    })
  );
  let length = 0;
  for (const part of parts) {
    length += part.length;
  }
  const data = new Float32Array(length);
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.length;
  }
  return data;
}

// eslint-disable-next-line max-lines-per-function
async function fetchAndRenderData(
  datavar: zarr.Array<zarr.DataType, zarr.AsyncReadable>,
  isCurrent: () => boolean,
  stageDisplay: boolean
) {
  const deferDisplay = store.isStreamlineLayerEnabled() || stageDisplay;
  const { dimensionRanges, indices, dimensionNames } =
    await buildDimensionConfig(datavar);
  store.requestedDimRanges = dimensionRanges;
  store.requestedSpatialRanges = loadedValueRanges
    ? [...dimensionRanges.slice(1).map(() => null), loadedValueRanges]
    : null;
  const plotData = await fetchPlotData(indices);
  if (!isCurrent()) {
    return;
  }
  const { min, max, missingValue, fillValue } = decodeVariableDataAndGetBounds(
    datavar,
    plotData
  );
  const batches: TGridDataValueBatch[] = [];
  const result = await buildTriangularData(
    { data: plotData, batchSize: BATCH_SIZE },
    {
      onMetadata: () => undefined,
      onBatch: (batch) => {
        if (!("positionValues" in batch)) {
          batches.push(batch);
          if (!deferDisplay && isCurrent()) {
            updateDataBatch(batch);
          }
        }
      },
    }
  );
  const hoverIndex = createSerializedGeoSampleIndex(result.hoverIndexData);

  if (!isCurrent()) {
    return;
  }
  const dimInfo = await getDimensionValues(dimensionRanges, indices);
  const scalarInfo = {
    attrs: datavar.attrs,
    dimInfo,
    bounds: { low: min, high: max },
    dimRanges: dimensionRanges,
  };
  const renderScalar = () => {
    showMeshes();
    batches.forEach(updateDataBatch);
    setHoverLookupFromIndex(hoverIndex, fillValue, missingValue);
  };
  if (!isCurrent()) {
    return;
  }
  scalarCache.captureScalar({
    render: renderScalar,
    info: scalarInfo,
    indices: indices as number[],
    data: plotData,
    missingValue,
    fillValue,
    isCurrent,
  });
  await streamlines.setContext({
    latitudes: Float32Array.from(result.hoverIndexData.latitudes),
    longitudes: Float32Array.from(result.hoverIndexData.longitudes),
    dimensionNames,
    indices,
    spatialDimensionNames: [
      triangularMesh?.spatialDimension ?? dimensionNames.at(-1)!,
    ],
  });
  if (isCurrent() && !store.streamlineMagnitudeDisplayed) {
    await scalarCache.restoreScalar();
  }
}

onBeforeMount(async () => {
  await datasourceUpdate();
});

onBeforeUnmount(() => {
  terminateTriangularWorker();
  terminateGridDataWorker();
});

defineExpose({ makeSnapshot, toggleRotate, applyCameraPreset });
</script>

<template>
  <div ref="box" class="globe_box" tabindex="0" autofocus>
    <canvas ref="canvas" class="globe_canvas"> </canvas>
  </div>
</template>
