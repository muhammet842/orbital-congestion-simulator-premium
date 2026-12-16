import { describe, expect, it } from 'vitest';
import { Frustum, Line, Matrix4, PerspectiveCamera, Vector3 } from 'three';
import { twoline2satrec } from 'satellite.js';
import type { TrackedObject } from '../types';
import { SelectionMarker } from './SelectionMarker';

const iss = {
  satrec: twoline2satrec(
    '1 25544U 98067A   19156.50900463  .00003075  00000-0  59442-4 0  9992',
    '2 25544  51.6433  59.2583 0008217  16.4489 347.6017 15.51174618173442',
  ),
} as unknown as TrackedObject;

function groundLink(marker: SelectionMarker): Line {
  return marker.group.children.find((c): c is Line => c instanceof Line)!;
}

/** The line's end points: [on the ground, at the satellite]. */
function endPoints(line: Line): [Vector3, Vector3] {
  const p = line.geometry.getAttribute('position');
  return [new Vector3().fromBufferAttribute(p, 0), new Vector3().fromBufferAttribute(p, 1)];
}

/** Whether the renderer would draw the line (three.js's own check, see WebGLRenderer.projectObject). */
function isDrawn(line: Line, camera: PerspectiveCamera): boolean {
  camera.updateMatrixWorld();
  const frustum = new Frustum().setFromProjectionMatrix(
    new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  );
  return !line.frustumCulled || frustum.intersectsObject(line);
}

/** The globe camera above the satellite, looking at Earth's centre. */
function cameraAbove(line: Line, distance: number): PerspectiveCamera {
  const camera = new PerspectiveCamera(45, 1, 0.01, 1000);
  camera.position.copy(endPoints(line)[1]).setLength(distance);
  camera.lookAt(0, 0, 0);
  return camera;
}

describe('SelectionMarker ground link', () => {
  const start = new Date('2019-06-05T12:00:00Z');

  it('runs from the ground straight up to the satellite', () => {
    const marker = new SelectionMarker();
    marker.update(0, [iss], start);
    const [ground, satellite] = endPoints(groundLink(marker));
    expect(marker.group.visible).toBe(true);
    expect(ground.length()).toBeLessThan(satellite.length());
    expect(ground.angleTo(satellite)).toBeLessThan(1e-6);
  });

  it('is still drawn close up after the satellite has moved on', () => {
    const marker = new SelectionMarker();
    const line = groundLink(marker);
    marker.update(0, [iss], start);
    expect(isDrawn(line, cameraAbove(line, 4.5))).toBe(true); // first frame, zoomed out

    // A third of an orbit later; 1.35 is the closest the globe camera gets.
    marker.update(0, [iss], new Date(start.getTime() + 30 * 60_000));
    for (const distance of [4.5, 2, 1.35]) {
      expect(isDrawn(line, cameraAbove(line, distance)), `camera at ${distance}`).toBe(true);
    }
  });
});
