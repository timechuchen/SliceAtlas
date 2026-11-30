"""Read static label meshes and intersect them with axis-aligned planes."""
from __future__ import annotations

from bisect import bisect_right
from collections import defaultdict
from dataclasses import dataclass, field
from functools import cached_property, lru_cache
from io import BytesIO, TextIOWrapper
import math
import struct
import zlib

import numpy as np

from surface import SurfaceRenderer, span_samples


AXES = {"X": (0, 2, 1), "Y": (1, 0, 2), "Z": (2, 0, 1)}
MAX_SLICES = 128
FBX_MAGIC = b"Kaydara FBX Binary  \x00\x1a\x00"
SCALARS = {"Y": "h", "C": "?", "B": "b", "I": "i", "L": "q", "F": "f", "D": "d"}
ARRAYS = {"f": "<f4", "d": "<f8", "i": "<i4", "l": "<i8", "b": "u1", "c": "i1"}
GEOMETRY_FIELDS = {b"Vertices", b"PolygonVertexIndex"}


@dataclass
class Node:
    name: bytes
    props: list
    children: list[Node]

    def get(self, name):
        return next((child for child in self.children if child.name == name), None)

    def values(self, name):
        child = self.get(name)
        return child.props if child else []


class BinaryFBX:
    """Read the mesh, transform and connection records of a binary FBX."""

    def __init__(self, data):
        self.data = memoryview(data)
        self.position = len(FBX_MAGIC)
        if not data.startswith(FBX_MAGIC):
            raise ValueError("请使用二进制 FBX 文件，或将模型另存为 OBJ。")
        version, = self.unpack("<I")
        if version < 7000:
            raise ValueError("请将 FBX 另存为 7.x 二进制格式。")
        self.header = "<QQQB" if version >= 7500 else "<IIIB"

    def unpack(self, fmt):
        values = struct.unpack_from(fmt, self.data, self.position)
        self.position += struct.calcsize(fmt)
        return values

    def take(self, size):
        start = self.position
        self.position += size
        if self.position > len(self.data):
            raise ValueError("FBX 记录被截断。")
        return self.data[start:self.position]

    def prop(self):
        kind = chr(self.unpack("<B")[0])
        if kind in SCALARS:
            return self.unpack("<" + SCALARS[kind])[0]
        if kind in ("S", "R"):
            size, = self.unpack("<I")
            return bytes(self.take(size))
        if kind in ARRAYS:
            count, encoding, size = self.unpack("<III")
            dtype = np.dtype(ARRAYS[kind])
            expected = count * dtype.itemsize
            payload = self.take(size)
            if expected > 256 * 1024 * 1024:
                raise ValueError("FBX 中的单个网格数组太大。")
            if encoding == 1:
                decoder = zlib.decompressobj()
                payload = decoder.decompress(payload, expected + 1)
                if not decoder.eof:
                    raise ValueError("FBX 几何压缩记录不完整或长度异常。")
            if encoding not in (0, 1) or len(payload) != expected:
                raise ValueError("FBX 几何数组长度异常。")
            return np.frombuffer(payload, dtype=dtype)
        raise ValueError(f"无法识别的 FBX 属性 {kind!r}。")

    def nodes(self, limit, parent=b"", depth=0):
        if depth > 100:
            raise ValueError("FBX 场景层级过深。")
        result = []
        while self.position + struct.calcsize(self.header) <= limit:
            end, count, property_length, name_size = self.unpack(self.header)
            if end == 0:
                break
            name = bytes(self.take(name_size))
            property_end = self.position + property_length
            if not self.position <= property_end <= end <= limit:
                raise ValueError("FBX 节点长度异常。")
            if parent == b"Geometry" and name not in GEOMETRY_FIELDS:
                self.position = end
                continue
            if parent == b"" and name not in (b"Objects", b"Connections", b"GlobalSettings", b"Definitions"):
                self.position = end
                continue
            if parent == b"Objects" and name not in (b"Geometry", b"Model"):
                self.position = end
                continue
            if count > property_length:
                raise ValueError("FBX 属性数量异常。")
            props = [self.prop() for _ in range(count)]
            if self.position != property_end:
                raise ValueError("FBX 属性长度异常。")
            children = self.nodes(end, name, depth + 1)
            self.position = end
            result.append(Node(name, props, children))
        return result

    def read(self):
        return Node(b"", [], self.nodes(len(self.data)))


def properties(node):
    group = node.get(b"Properties70") or node.get(b"Properties60")
    return {p.props[0]: p.props[4:] for p in group.children if len(p.props) >= 5} if group else {}


def fbx_name(node):
    return node.props[1].split(b"\x00\x01", 1)[0].decode("utf-8", errors="replace")


def translation(vector):
    matrix = np.eye(4)
    matrix[:3, 3] = vector
    return matrix


def scaling(values):
    return np.diag([*values, 1.0])


def rotation(angles, order="XYZ"):
    values = dict(zip("XYZ", np.deg2rad(angles)))
    matrix = np.eye(4)
    for axis in order:
        a = "XYZ".index(axis)
        i, j = (a + 1) % 3, (a + 2) % 3
        c, s = np.cos(values[axis]), np.sin(values[axis])
        turn = np.eye(4)
        turn[i, i] = turn[j, j] = c
        turn[i, j], turn[j, i] = -s, s
        matrix = turn @ matrix
    return matrix


def fbx_transforms(props):
    zero = (0, 0, 0)
    one = (1, 1, 1)

    def val(key, fallback=zero):
        return props.get(key, fallback)

    order = int(val(b"RotationOrder", (0,))[0])
    if not 0 <= order < 6:
        raise ValueError("该 FBX 使用了不支持的球面旋转顺序。")
    ro = translation(val(b"RotationOffset"))
    rp = translation(val(b"RotationPivot"))
    so = translation(val(b"ScalingOffset"))
    sp = translation(val(b"ScalingPivot"))
    animated_rotation = rotation(val(b"Lcl Rotation"), ("XYZ", "XZY", "YZX", "YXZ", "ZXY", "ZYX")[order])
    local_rotation = rotation(val(b"PreRotation")) @ animated_rotation @ rotation(val(b"PostRotation")).T
    local_scale = scaling(val(b"Lcl Scaling", one))
    local = translation(val(b"Lcl Translation")) @ ro @ rp @ local_rotation @ np.linalg.inv(rp)
    local = local @ so @ sp @ local_scale @ np.linalg.inv(sp)
    geometric = (
        translation(val(b"GeometricTranslation")) @ rotation(val(b"GeometricRotation"))
        @ scaling(val(b"GeometricScaling", one))
    )
    return local, local_rotation, local_scale, geometric


def triangulate_polygon(vertices, indices):
    """Use ear clipping for planar n-gons, including concave faces."""
    if len(indices) == 3:
        return [indices]
    if len(indices) < 3:
        return []
    if indices[0] == indices[-1]:
        indices = indices[:-1]
    points = vertices[indices]
    normal = np.cross(points, np.roll(points, -1, axis=0)).sum(axis=0)
    points = np.delete(points, np.argmax(np.abs(normal)), axis=1)
    area = (points[:, 0] * np.roll(points[:, 1], -1) - points[:, 1] * np.roll(points[:, 0], -1)).sum()
    epsilon = max(np.ptp(points, axis=0).max() ** 2 * 1e-12, np.finfo(float).tiny)
    if abs(area) <= epsilon:
        return []
    direction = 1 if area > 0 else -1

    def cross(a, b, p):
        return ((b[0] - a[0]) * (p[..., 1] - a[1]) - (b[1] - a[1]) * (p[..., 0] - a[0])) * direction

    remaining = list(range(len(indices)))
    triangles = []
    while len(remaining) > 3:
        for offset, middle in enumerate(remaining):
            prev, after = remaining[offset - 1], remaining[(offset + 1) % len(remaining)]
            a, b, c = points[[prev, middle, after]]
            if cross(a, b, c) <= epsilon:
                continue
            others = points[[i for i in remaining if i not in (prev, middle, after)]]
            if np.any((cross(a, b, others) >= -epsilon) & (cross(b, c, others) >= -epsilon)
                      & (cross(c, a, others) >= -epsilon)):
                continue
            triangles.append([indices[prev], indices[middle], indices[after]])
            remaining.pop(offset)
            break
        else:
            raise ValueError("网格中存在无法三角化的多边形，请先使用三角面导出模型。")
    triangles.append([indices[i] for i in remaining])
    return triangles


def fbx_faces(vertices, raw):
    raw = raw.astype(np.int64, copy=False)
    ends = np.flatnonzero(raw < 0)
    if not len(ends) or ends[-1] != len(raw) - 1:
        raise ValueError("FBX 多边形索引不完整。")
    indices = np.where(raw < 0, ~raw, raw)
    if np.any(indices >= len(vertices)):
        raise ValueError("FBX 多边形引用了不存在的顶点。")
    if np.all(np.diff(ends, prepend=-1) == 3):
        return indices.reshape(-1, 3)
    triangles = []
    for polygon in np.split(indices, ends[:-1] + 1):
        triangles.extend(triangulate_polygon(vertices, polygon.tolist()))
    return np.asarray(triangles, dtype=np.int64).reshape(-1, 3)


def read_fbx(data):
    root = BinaryFBX(data).read()
    objects = root.get(b"Objects")
    connections = root.get(b"Connections")
    if not objects or not connections:
        raise ValueError("FBX 缺少网格对象或场景连接。")
    models = {n.props[0]: n for n in objects.children if n.name == b"Model" and len(n.props) >= 3}
    parents = {}
    links = defaultdict(list)
    for node in connections.children:
        if len(node.props) >= 3 and node.props[0] == b"OO":
            child, parent = node.props[1:3]
            if child in models:
                parents[child] = parent
            links[child].append(parent)

    definitions = root.get(b"Definitions")
    template = next((n.get(b"PropertyTemplate") for n in definitions.children
                     if n.name == b"ObjectType" and n.props == [b"Model"]), None) if definitions else None
    defaults = properties(template) if template else {}

    @lru_cache(maxsize=None)
    def transform(model_id, trail=()):
        if model_id not in models:
            return np.eye(4), np.eye(4), np.eye(4)
        if model_id in trail or len(trail) >= 100:
            raise ValueError("FBX 场景变换层级异常。")
        props = defaults | properties(models[model_id])
        local, local_rotation, local_scale, _ = fbx_transforms(props)
        parent_id = parents.get(model_id)
        if parent_id not in models:
            return local, local_rotation, local_scale
        # FBX offers three distinct ways to inherit the parent's scale.
        # Keep the rotation and scale factors separate, including for sheared results.
        world, parent_rotation, parent_scale = transform(parent_id, trail + (model_id,))
        mode = props.get(b"InheritType", (0,))[0]
        world_rotation = parent_rotation @ local_rotation
        if mode == 1:  # RSrs
            world_scale = local_rotation.T @ parent_scale @ local_rotation @ local_scale
        elif mode == 2:  # Rrs
            parent_props = defaults | properties(models[parent_id])
            parent_local_scale = np.asarray(parent_props.get(b"Lcl Scaling", (1, 1, 1)), dtype=float)
            if np.any(parent_local_scale == 0):
                raise ValueError("FBX 包含无法继承的零缩放。")
            world_scale = parent_scale @ scaling(1 / parent_local_scale) @ local_scale
        else:  # RrSs
            world_scale = parent_scale @ local_scale
        matrix = world_rotation @ world_scale
        matrix[:, 3] = world @ local[:, 3]
        return matrix, world_rotation, world_scale

    meshes = []
    for geometry in objects.children:
        if geometry.name != b"Geometry" or geometry.props[-1] != b"Mesh":
            continue
        vertices_data = geometry.values(b"Vertices")
        faces_data = geometry.values(b"PolygonVertexIndex")
        if not vertices_data or not faces_data or not len(faces_data[0]):
            continue
        vertices = vertices_data[0].reshape(-1, 3)
        if not np.isfinite(vertices).all():
            raise ValueError("FBX 中存在无效顶点坐标。")
        faces = fbx_faces(vertices, faces_data[0])
        instances = [m for m in links[geometry.props[0]] if m in models] or [None]
        for model_id in instances:
            matrix, _, _ = transform(model_id)
            name = fbx_name(geometry)
            if model_id is not None:
                model_name = fbx_name(models[model_id])
                parent_id = parents.get(model_id)
                if parent_id in models and model_name == f"{fbx_name(models[parent_id])}_child":
                    name = fbx_name(models[parent_id])
                else:
                    name = model_name or name
                props = defaults | properties(models[model_id])
                matrix = matrix @ fbx_transforms(props)[-1]
            transformed = vertices @ matrix[:3, :3].T + matrix[:3, 3]
            if len(faces):
                meshes.append((name, transformed[faces]))

    global_settings = root.get(b"GlobalSettings")
    settings = properties(global_settings) if global_settings else {}
    up = settings.get(b"UpAxis", (1,))[0]
    scale = settings.get(b"UnitScaleFactor", (None,))[0]
    return meshes, {"format": "FBX", "up": "XYZ"[up] if up in (0, 1, 2) else None, "fbx_unit_scale": scale}


def read_obj(data):
    vertices = []
    polygons = defaultdict(list)
    name = "Mesh"
    object_name = None
    for line in TextIOWrapper(BytesIO(data), encoding="utf-8-sig", errors="replace"):
        words = line.split("#", 1)[0].split()
        if not words:
            continue
        kind, *args = words
        if kind == "v" and len(args) >= 3:
            vertices.append([float(x) for x in args[:3]])
        elif kind == "o":
            object_name = " ".join(args) or None
            name = object_name or "Mesh"
        elif kind == "g":
            group = " ".join(args)
            name = (f"{object_name} / {group}" if object_name else group) if group else (object_name or "Mesh")
        elif kind == "f" and len(args) >= 3:
            indices = [int(token.split("/")[0]) for token in args]
            indices = [i - 1 if i > 0 else len(vertices) + i if i < 0 else -1 for i in indices]
            if any(i < 0 for i in indices):
                raise ValueError("OBJ 多边形引用了不存在的顶点。")
            polygons[name].append(indices)
    points = np.asarray(vertices, dtype=float).reshape(-1, 3)
    if not np.isfinite(points).all():
        raise ValueError("OBJ 中存在无效顶点坐标。")
    meshes = []
    for name, faces in polygons.items():
        if any(max(face) >= len(points) for face in faces):
            raise ValueError("OBJ 多边形引用了不存在的顶点。")
        triangles = [tri for face in faces for tri in triangulate_polygon(points, face)]
        if triangles:
            meshes.append((name, points[np.asarray(triangles)]))
    return meshes, {"format": "OBJ", "up": None, "fbx_unit_scale": None}


@dataclass
class Mesh:
    name: str
    triangles: np.ndarray
    bounds: np.ndarray = field(init=False)
    minimum: np.ndarray = field(init=False)
    maximum: np.ndarray = field(init=False)

    def __post_init__(self):
        self.minimum = self.triangles.min(axis=1)
        self.maximum = self.triangles.max(axis=1)
        self.bounds = np.array([self.minimum.min(axis=0), self.maximum.max(axis=0)])

    @cached_property
    def details(self):
        low, high = self.bounds
        extent = high - low
        scale = float(extent.max()) or 1
        points = (self.triangles - low) / scale
        centers = points.mean(axis=1)
        edges = np.cross(points[:, 1] - points[:, 0], points[:, 2] - points[:, 0])
        area = np.linalg.norm(edges, axis=1) / 2
        total = float(area.sum())
        center = np.average(centers, weights=area, axis=0) if total else centers.mean(axis=0)
        surface_area = total * scale * scale
        return {
            "center": (low + center * scale).tolist(),
            "bounds": self.bounds.tolist(),
            "extent": extent.tolist(),
            "area": surface_area if np.isfinite(surface_area) else None,
            "triangles": len(self.triangles),
        }


@dataclass(frozen=True)
class Contours:
    closed: tuple
    open: tuple


def trace_contours(segments, tolerance):
    if len(segments) == 0:
        return Contours((), ())
    points = segments.reshape(-1, 2)
    grid = np.rint((points - points.min(axis=0)) / tolerance).astype(np.int64)
    _, representatives, indices = np.unique(grid, axis=0, return_index=True, return_inverse=True)
    points = points[representatives]
    edges = np.unique(np.sort(indices.reshape(-1, 2), axis=1), axis=0)
    neighbors = defaultdict(set)
    for a, b in edges.tolist():
        if a != b:
            neighbors[a].add(b)
            neighbors[b].add(a)

    closed, opened = [], []

    def walk(start):
        path = [start]
        while neighbors[path[-1]]:
            source = path[-1]
            if len(path) > 1 and len(neighbors[source]) > 1:
                incoming = points[source] - points[path[-2]]

                def straightness(candidate):
                    outgoing = points[candidate] - points[source]
                    return (-float(np.dot(incoming, outgoing) / np.linalg.norm(outgoing)), candidate)

                target = min(neighbors[source], key=straightness)
            else:
                target = min(neighbors[source])
            neighbors[source].remove(target)
            neighbors[target].remove(source)
            if target == start:
                closed.append(points[path])
                return
            path.append(target)
        if len(path) > 1:
            opened.append(points[path])

    for start in neighbors:
        if len(neighbors[start]) == 1:
            walk(start)
    for start in neighbors:
        while neighbors[start]:
            walk(start)
    return Contours(tuple(closed), tuple(opened))


def cut_mesh(mesh, axis, position, tolerance):
    a, u, v = AXES[axis]
    low, high = mesh.bounds[:, a]
    if position < low or position > high:
        return Contours((), ())
    # At the lower boundary choose the interior sided limit so a cut on
    # a coplanar exterior face follows the same convention as the upper one.
    level = np.nextafter(position, np.inf) if position == low else position
    candidates = (mesh.minimum[:, a] < level) & (mesh.maximum[:, a] >= level)
    triangles = mesh.triangles[candidates]
    coordinates = triangles[:, :, a]
    other_coordinates = np.roll(coordinates, -1, axis=1)
    rows, edges = np.nonzero((coordinates < level) != (other_coordinates < level))
    begins = triangles[rows, edges]
    ends = triangles[rows, (edges + 1) % 3]
    proportion = (level - begins[:, a]) / (ends[:, a] - begins[:, a])
    points = begins[:, [u, v]] + proportion[:, None] * (ends[:, [u, v]] - begins[:, [u, v]])
    segments = points.reshape(-1, 2, 2)
    coplanar = mesh.triangles[(mesh.minimum[:, a] == position) & (mesh.maximum[:, a] == position)]
    if len(coplanar):
        faces = coplanar[:, :, [u, v]]
        edges = np.stack((faces, np.roll(faces, -1, axis=1)), axis=2).reshape(-1, 2, 2)
        forward = ((edges[:, 0, 0] < edges[:, 1, 0])
                   | ((edges[:, 0, 0] == edges[:, 1, 0]) & (edges[:, 0, 1] <= edges[:, 1, 1])))
        edges[~forward] = edges[~forward, ::-1]
        unique, counts = np.unique(edges.reshape(-1, 4), axis=0, return_counts=True)
        boundary = unique[counts % 2 == 1].reshape(-1, 2, 2)
        segments = np.concatenate((segments, boundary))
    return trace_contours(segments, tolerance)


def paint_cut_region(mask, rings):
    """Rasterize one label's closed paths with the same even-odd fill as the figure."""
    start = np.concatenate(rings)
    end = np.concatenate([np.roll(ring, -1, axis=0) for ring in rings])
    delta = end - start
    low, high = np.ceil(np.sort([start[:, 1], end[:, 1]], axis=0) - .5).astype(int)
    edge, row = span_samples(low, high, mask.shape[0])
    if not len(row):
        return
    x = start[edge, 0] + (row + .5 - start[edge, 1]) * delta[edge, 0] / delta[edge, 1]
    order = np.lexsort((x, row))
    left, right = np.ceil(x[order].reshape(-1, 2).T - .5).astype(int)
    span, col = span_samples(left, right, mask.shape[1])
    mask[row[order[::2]][span], col] = True


def dilate_cut_mask(mask, radius):
    """Expand covered pixels by a disk of the given radius."""
    columns = np.arange(mask.shape[1], dtype=np.int32)
    left = np.maximum.accumulate(np.where(mask, columns, -radius - 1), axis=1)
    right = np.minimum.accumulate(np.where(mask, columns, len(columns) + radius)[:, ::-1], axis=1)[:, ::-1]
    distances = np.minimum(columns - left, right - columns)
    expanded = distances <= radius
    for offset in range(1, radius + 1):
        reach = math.isqrt(radius * radius - offset * offset)
        covered = distances <= reach
        expanded[offset:] |= covered[:-offset]
        expanded[:-offset] |= covered[offset:]
    return expanded


def fill_cut_interior(mask):
    """Fill the space bounded by the outer contour, keeping exterior gaps open."""
    transitions = np.diff(~mask, axis=1, prepend=False, append=False)
    runs = [np.flatnonzero(row).tolist() for row in transitions]
    starts = [row[::2] for row in runs]
    ends = [row[1::2] for row in runs]
    interior = np.ones_like(mask)
    pending = [(0, 0)]
    visited = {(0, 0)}
    while pending:
        row, index = pending.pop()
        left, right = starts[row][index], ends[row][index]
        interior[row, left:right] = False
        for neighbor in (row - 1, row + 1):
            if not 0 <= neighbor < len(runs):
                continue
            first = bisect_right(ends[neighbor], left)
            for index in range(first, len(starts[neighbor])):
                if starts[neighbor][index] >= right:
                    break
                key = (neighbor, index)
                if key not in visited:
                    visited.add(key)
                    pending.append(key)
    return interior


def cut_outline(section):
    """Trace an opaque slice backing from the union of its label contours."""
    shapes = [[ring for ring in contour.closed if len(ring) >= 3] for contour in section.values()]
    rings = [ring for shape in shapes for ring in shape]
    if not rings:
        return ()
    points = np.concatenate(rings)
    low, high = points.min(axis=0), points.max(axis=0)
    span = high - low
    if not span.max():
        return ()
    unit = span.max()
    resolution = 512
    width, height = np.ceil(span / unit * resolution).astype(int) + 8
    mask = np.zeros((height, width), dtype=bool)
    for shape in shapes:
        if shape:
            paint_cut_region(mask, [(ring - low) / unit * resolution + 4 for ring in shape])

    # Atlas label meshes can leave openings to the exterior even across a solid slice.
    # Close those gaps with a round kernel before filling the inferred interior.
    radius = round(resolution * .055)
    padded = np.pad(mask, radius)
    expanded = dilate_cut_mask(padded, radius)
    closed = ~dilate_cut_mask(~expanded, radius)
    mask |= closed[radius:-radius, radius:-radius]
    mask = fill_cut_interior(mask).astype(np.uint8)

    # Marching squares follows the boundary between covered and empty raster samples.
    north, east, south, west = (.5, 0), (1, .5), (.5, 1), (0, .5)
    edges = ((), ((north, west),), ((north, east),), ((west, east),), ((east, south),),
             ((north, west), (east, south)), ((north, south),), ((west, south),), ((west, south),),
             ((north, south),), ((north, east), (west, south)), ((east, south),), ((west, east),),
             ((north, east),), ((north, west),))
    cases = mask[:-1, :-1] + 2 * mask[:-1, 1:] + 4 * mask[1:, 1:] + 8 * mask[1:, :-1]
    segments = []
    for code, pairs in enumerate(edges[1:], 1):
        y, x = np.nonzero(cases == code)
        cells = np.column_stack((x, y))[:, None, :]
        segments.extend(cells + np.asarray(pair) for pair in pairs)
    traced = trace_contours(np.concatenate(segments), .25)
    outline = []
    for ring in traced.closed:
        incoming = ring - np.roll(ring, 1, axis=0)
        outgoing = np.roll(ring, -1, axis=0) - ring
        corners = incoming[:, 0] * outgoing[:, 1] != incoming[:, 1] * outgoing[:, 0]
        outline.append((ring[corners] - 3.5) / resolution * unit + low)
    return tuple(outline)


class Model:
    def __init__(self, filename, data):
        self.filename = filename
        extension = filename.rsplit(".", 1)[-1].lower()
        readers = {"fbx": read_fbx, "obj": read_obj}
        if extension not in readers:
            raise ValueError("请选择 .fbx 或 .obj 网格文件。")
        raw_meshes, self.info = readers[extension](data)
        if not raw_meshes:
            raise ValueError("文件中没有可切片的多边形网格。")
        labels = defaultdict(list)
        for name, triangles in raw_meshes:
            labels[name or "Mesh"].append(triangles)
        self.meshes = [Mesh(name, np.concatenate(labels[name])) for name in sorted(labels, key=str.casefold)]
        self.bounds = np.array([np.min([m.bounds[0] for m in self.meshes], axis=0),
                                np.max([m.bounds[1] for m in self.meshes], axis=0)])
        if not np.isfinite(self.bounds).all():
            raise ValueError("模型变换后的坐标无效。")
        extent = np.ptp(self.bounds, axis=0)
        if not np.isfinite(extent).all() or extent.max() <= 0:
            raise ValueError("模型没有可用的空间尺寸。")
        self.tolerance = max(extent.max() * 1e-8, np.max(np.abs(self.bounds)) * 1e-14)
        self.cut = lru_cache(maxsize=MAX_SLICES)(self._cut)
        self.cut_outline = lru_cache(maxsize=MAX_SLICES)(self._cut_outline)
        self.surface = SurfaceRenderer(self.meshes, self.bounds)

    def _cut(self, axis, position):
        return {index: result for index, mesh in enumerate(self.meshes)
                if (result := cut_mesh(mesh, axis, position, self.tolerance)).closed or result.open}

    def _cut_outline(self, axis, position):
        return cut_outline(self.cut(axis, position))

    def metadata(self):
        return {
            **self.info,
            "filename": self.filename,
            "bounds": self.bounds.tolist(),
            "triangles": sum(len(mesh.triangles) for mesh in self.meshes),
            "labels": [mesh.name for mesh in self.meshes],
            "label_details": [mesh.details for mesh in self.meshes],
        }
