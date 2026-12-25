import * as Cesium from 'cesium';
import { fetchCctvCatalogue, fetchCctvFrame, groupCctvCameras } from './cctvProvider.js';

const VIEWPORT_DEBOUNCE_MS = 350;
const MAX_MARKERS = 250;

export function createCctvLayer({ viewer, dataSource, onStatus, onSelectionInvalidated }) {
  let enabled = false;
  let catalogueController = null;
  let frameController = null;
  let moveTimer = null;
  let generation = 0;
  let frameUrl = null;
  let selectedCameraId = null;
  const entitiesById = new Map();

  const status = (message, type = 'info') => onStatus?.(message, type);

  function releaseFrame() {
    frameController?.abort();
    frameController = null;
    if (frameUrl) URL.revokeObjectURL(frameUrl);
    frameUrl = null;
  }

  function clearSelection() {
    selectedCameraId = null;
    releaseFrame();
  }

  function viewportBounds() {
    const rectangle = viewer.camera.computeViewRectangle(viewer.scene.globe.ellipsoid);
    if (!rectangle) return null;
    return {
      west: Cesium.Math.toDegrees(rectangle.west),
      south: Cesium.Math.toDegrees(rectangle.south),
      east: Cesium.Math.toDegrees(rectangle.east),
      north: Cesium.Math.toDegrees(rectangle.north),
    };
  }

  function renderCameras(cameras) {
    const existing = new Set(entitiesById.keys());
    for (const camera of groupCctvCameras(cameras.slice(0, MAX_MARKERS))) {
      existing.delete(camera.id);
      let entity = entitiesById.get(camera.id);
      if (!entity) {
        entity = dataSource.entities.add({
          id: `cctv:${camera.id}`,
          position: Cesium.Cartesian3.fromDegrees(camera.lon, camera.lat, 0),
          point: {
            pixelSize: 7,
            color: Cesium.Color.fromCssColorString('#f0c66b'),
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 1,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
          label: {
            text: camera.name,
            font: '10px monospace',
            fillColor: Cesium.Color.fromCssColorString('#f0d99a'),
            showBackground: true,
            backgroundColor: Cesium.Color.BLACK.withAlpha(0.76),
            pixelOffset: new Cesium.Cartesian2(9, 0),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            show: false,
          },
        });
        entitiesById.set(camera.id, entity);
      } else {
        entity.position = Cesium.Cartesian3.fromDegrees(camera.lon, camera.lat, 0);
        if (entity.label) entity.label.text = camera.name;
      }
      const cameraViews = camera.cameras || [camera];
      const selectedView = cameraViews.find((view) => view.id === selectedCameraId) || cameraViews[0];
      if (selectedCameraId && !cameraViews.some((view) => view.id === selectedCameraId)) {
        clearSelection();
        onSelectionInvalidated?.();
      }
      entity.gevMeta = {
        layerId: 'cctv',
        type: 'CCTV',
        name: camera.name,
        id: camera.cameras?.[0]?.id || camera.id,
        source: camera.source,
        updated: camera.updatedAt || new Date().toISOString(),
        altitude: 0,
        camera: selectedView,
        cameras: cameraViews,
      };
      entity.gevVisual = { color: Cesium.Color.fromCssColorString('#f0c66b'), pixelSize: 7 };
    }
    for (const id of existing) {
      const entity = entitiesById.get(id);
      if (entity) dataSource.entities.remove(entity);
      if (entity?.gevMeta?.cameras?.some((camera) => camera.id === selectedCameraId)) { clearSelection(); onSelectionInvalidated?.(); }
      entitiesById.delete(id);
    }
    viewer.scene.requestRender();
  }

  async function loadViewport() {
    if (!enabled) return 0;
    const bounds = viewportBounds();
    if (!bounds) {
      status('CCTV VIEWPORT UNAVAILABLE // AIM AT EARTH', 'warn');
      return 0;
    }
    const request = ++generation;
    catalogueController?.abort();
    catalogueController = new AbortController();
    try {
      const result = await fetchCctvCatalogue(bounds, { signal: catalogueController.signal, limit: MAX_MARKERS });
      if (!enabled || request !== generation) return null;
      renderCameras(result.cameras);
      status(`CCTV CAMERAS // ${result.cameras.length} IN VIEW`, 'ok');
      return result.cameras.length;
    } catch (error) {
      if (error?.name === 'AbortError') return null;
      status(`CCTV UNAVAILABLE // ${String(error?.message || error).slice(0, 64)}`, 'warn');
      throw error;
    }
  }

  function onCameraMove() {
    if (!enabled) return;
    window.clearTimeout(moveTimer);
    moveTimer = window.setTimeout(() => { void loadViewport().catch(() => {}); }, VIEWPORT_DEBOUNCE_MS);
  }

  function enable() {
    if (enabled) return;
    enabled = true;
    dataSource.show = true;
    viewer.camera.moveEnd.addEventListener(onCameraMove);
    void loadViewport().catch(() => {});
  }

  function disable() {
    if (!enabled) return;
    enabled = false;
    generation++;
    window.clearTimeout(moveTimer);
    moveTimer = null;
    viewer.camera.moveEnd.removeEventListener(onCameraMove);
    catalogueController?.abort();
    catalogueController = null;
    const hadSelection = Boolean(selectedCameraId);
    clearSelection();
    if (hadSelection) onSelectionInvalidated?.();
    entitiesById.clear();
    dataSource.entities.removeAll();
    dataSource.show = false;
    viewer.scene.requestRender();
  }

  async function loadSelectedFrame(cameraId) {
    if (!enabled || !cameraId || cameraId !== selectedCameraId) return null;
    releaseFrame();
    frameController = new AbortController();
    const request = frameController;
    try {
      const blob = await fetchCctvFrame(cameraId, { signal: request.signal });
      if (!enabled || request !== frameController || cameraId !== selectedCameraId) return null;
      frameUrl = URL.createObjectURL(blob);
      return frameUrl;
    } catch (error) {
      if (error?.name === 'AbortError') return null;
      throw error;
    }
  }

  function selectCamera(camera) {
    clearSelection();
    selectedCameraId = camera?.id || null;
  }

  function destroy() {
    disable();
    generation++;
    releaseFrame();
  }

  return Object.freeze({
    enable,
    disable,
    destroy,
    clearSelection,
    selectCamera,
    loadSelectedFrame,
    isEnabled: () => enabled,
  });
}
