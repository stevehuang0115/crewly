// Source of three.min.js. Rebuild steps and pinned versions: see README.md in this folder.
import * as T from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
globalThis.THREE = { ...T, RoundedBoxGeometry, mergeGeometries, RoomEnvironment };
