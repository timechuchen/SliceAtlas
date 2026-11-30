"""Orthographic software renderer for labelled mesh surfaces."""

from __future__ import annotations

import base64
from dataclasses import dataclass
from functools import cached_property, lru_cache
import math
import struct
from threading import Lock
import zlib

import numpy as np


def camera_basis(axis, horizontal, vertical):
    """Map world coordinates into an orthonormal right/down/near camera frame."""
    a, u, v = np.eye(3)[list(axis)]
    azimuth, elevation = np.deg2rad([horizontal, vertical])
    right = math.sin(azimuth) * a - math.cos(azimuth) * u
    forward = math.cos(azimuth) * a + math.sin(azimuth) * u
    down = -math.cos(elevation) * v + math.sin(elevation) * forward
    near = math.cos(elevation) * forward + math.sin(elevation) * v
    return np.stack((right, down, near))


@dataclass(frozen=True)
class SurfaceLayer:
    rows: slice
    columns: slice
    depth: np.ndarray
    light: np.ndarray


@dataclass(frozen=True)
class SurfaceView:
    origin: np.ndarray
    pixels_per_unit: float
    height: int
    width: int
    near: float
    depth_span: float
    layers: tuple[SurfaceLayer, ...]


@dataclass(frozen=True)
class RenderMesh:
    vertices: np.ndarray
    faces: np.ndarray
    normals: np.ndarray
    face_normals: np.ndarray


def render_mesh(vertices, faces):
    triangles = vertices[faces]
    first = triangles[:, 1] - triangles[:, 0]
    second = triangles[:, 2] - triangles[:, 0]
    face_normals = np.cross(first, second)
    normal_sum = np.zeros_like(vertices)
    for corner in range(3):
        np.add.at(normal_sum, faces[:, corner], face_normals)
    lengths = np.linalg.norm(normal_sum, axis=1)
    unit_normals = np.divide(normal_sum, lengths[:, None], out=np.zeros_like(normal_sum),
                             where=lengths[:, None] > 0)
    return RenderMesh(vertices.astype(np.float32), faces, unit_normals.astype(np.float32),
                      face_normals.astype(np.float32))


def indexed_mesh(triangles):
    vertices, indices = np.unique(triangles.reshape(-1, 3), axis=0, return_inverse=True)
    return render_mesh(vertices, indices.reshape(-1, 3).astype(np.int32))


def preview_mesh(mesh):
    """Cluster nearby vertices within each label for the moving preview."""
    if len(mesh.faces) <= 256:
        return mesh
    cells = np.floor(mesh.vertices * 60).astype(np.int16)
    _, bins = np.unique(cells, axis=0, return_inverse=True)
    bins = bins.reshape(-1)
    counts = np.bincount(bins)
    vertices = np.column_stack([np.bincount(bins, weights=axis) / counts for axis in mesh.vertices.T])
    faces = bins[mesh.faces].astype(np.int32)
    a, b, c = faces.T
    faces = faces[(a != b) & (b != c) & (a != c)]
    if len(faces) < 4:
        return mesh
    _, unique = np.unique(np.sort(faces, axis=1), axis=0, return_index=True)
    return render_mesh(vertices, faces[np.sort(unique)])


def lighting(normals, faces, face_normals, basis):
    camera_normals = normals @ basis.T
    facing = np.where(face_normals @ basis[2] >= 0, 1, -1).astype(np.float32)
    key = camera_normals @ np.array([-.48, -.51, .71], dtype=np.float32)
    fill = camera_normals @ np.array([.62, .28, .73], dtype=np.float32)
    # Light both sides of an open or inconsistently oriented imported surface.
    return (.43 + .49 * np.maximum(0, key[faces] * facing[:, None])
            + .10 * np.maximum(0, fill[faces] * facing[:, None])).clip(0, 1)


def span_samples(first, end, limit):
    """Expand integer scanline intervals, with ends excluded."""
    first = first.clip(0, limit)
    length = np.maximum(0, end.clip(0, limit) - first)
    owners = np.repeat(np.arange(len(first)), length)
    starts = np.cumsum(length) - length
    return owners, first[owners] + np.arange(len(owners)) - starts[owners]


def paint_triangles(depth, light, points, brightness):
    x, y, z = np.moveaxis(points, -1, 0)
    rows, columns = depth.shape
    low = np.ceil(y.min(axis=1) - .5).astype(int)
    high = np.ceil(y.max(axis=1) - .5).astype(int)
    triangles, y_pixel = span_samples(low, high, rows)
    if not len(triangles):
        return

    dy = np.roll(y, -1, axis=1) - y
    dx = np.roll(x, -1, axis=1) - x
    x_per_y = np.divide(dx, dy, out=np.zeros_like(dx), where=dy != 0)
    dy = dy[triangles]
    t = (y_pixel.astype(np.float32) + .5)[:, None] - y[triangles]
    hits = x[triangles] + t * x_per_y[triangles]
    crosses = (t >= np.minimum(dy, 0)) & (t < np.maximum(dy, 0))
    left = np.min(hits, axis=1, where=crosses, initial=np.inf)
    right = np.max(hits, axis=1, where=crosses, initial=-np.inf)
    valid = np.isfinite(left) & np.isfinite(right)
    triangles, y_pixel, left, right = triangles[valid], y_pixel[valid], left[valid], right[valid]
    low = np.ceil(left - .5).astype(int)
    high = (np.floor(right - .5) + 1).astype(int)
    spans, x_pixel = span_samples(low, high, columns)
    if not len(spans):
        return

    triangle = triangles[spans]
    y_pixel = y_pixel[spans]
    # Evaluate barycentric coordinates for the pixels covered by each scanline.
    x10, x20 = x[:, 1] - x[:, 0], x[:, 2] - x[:, 0]
    y10, y20 = y[:, 1] - y[:, 0], y[:, 2] - y[:, 0]
    determinant = x10 * y20 - x20 * y10
    valid = determinant[triangle] != 0
    triangle, x_pixel, y_pixel = triangle[valid], x_pixel[valid], y_pixel[valid]
    relative_x = x_pixel.astype(np.float32) + .5 - x[triangle, 0]
    relative_y = y_pixel.astype(np.float32) + .5 - y[triangle, 0]
    weight_1 = (relative_x * y20[triangle] - relative_y * x20[triangle]) / determinant[triangle]
    weight_2 = (relative_y * x10[triangle] - relative_x * y10[triangle]) / determinant[triangle]

    def interpolate(values):
        a, b, c = values[triangle].T
        return a + (b - a) * weight_1 + (c - a) * weight_2

    index = y_pixel * columns + x_pixel
    z_pixel = interpolate(z)
    flat_depth = depth.reshape(-1)
    np.maximum.at(flat_depth, index, z_pixel)
    visible = flat_depth[index] == z_pixel
    light.reshape(-1)[index[visible]] = np.rint(interpolate(brightness)[visible].clip(0, 1) * 255).astype(np.uint8)


def render_layer(projected, brightness, origin, scale, width, height):
    coordinates = projected.copy()
    coordinates[:, :, :2] = (coordinates[:, :, :2] - origin) * scale
    low = np.maximum(0, np.floor(coordinates[:, :, :2].min(axis=(0, 1))).astype(int))
    high = np.minimum([width, height], np.ceil(coordinates[:, :, :2].max(axis=(0, 1))).astype(int))
    x, y = low
    w, h = high - low
    coordinates[:, :, :2] -= low
    depth = np.full((h, w), -np.inf, dtype=np.float32)
    light = np.zeros((h, w), dtype=np.uint8)
    spans = np.ceil(np.ptp(coordinates[:, :, :2], axis=1)) + 1
    work = np.cumsum(spans[:, 0] * spans[:, 1])
    start = 0
    while start < len(coordinates):
        budget_end = int(np.searchsorted(work, work[start] + 750_000))
        stop = min(start + 4096, max(start + 1, budget_end))
        paint_triangles(depth, light, coordinates[start:stop], brightness[start:stop])
        start = stop
    return SurfaceLayer(slice(y, y + h), slice(x, x + w), depth, light)


def png_data_uri(pixels):
    """Encode a transparent RGBA PNG without an extra image-library dependency."""
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    height, width, _ = pixels.shape
    rows = np.zeros((height, 1 + 4 * width), dtype=np.uint8)
    rows[:, 0] = 1  # PNG Sub filter
    rows[:, 1:] = pixels.reshape(height, width * 4)
    rows[:, 5:] -= pixels[:, :-1].reshape(height, 4 * (width - 1))
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    image = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
             + chunk(b"IDAT", zlib.compress(rows.tobytes(), 4)) + chunk(b"IEND", b""))
    return "data:image/png;base64," + base64.b64encode(image).decode("ascii")


class SurfaceRenderer:
    def __init__(self, meshes, bounds):
        self.meshes = meshes
        self.center = bounds[0] + np.ptp(bounds, axis=0) / 2
        self.depth_unit = float(np.ptp(bounds, axis=0).max())
        self._lock = Lock()
        self._cached_view = lru_cache(maxsize=2)(self._build_view)

    @cached_property
    def render_meshes(self):
        return [indexed_mesh((mesh.triangles - self.center) / self.depth_unit) for mesh in self.meshes]

    @cached_property
    def preview_meshes(self):
        return [preview_mesh(mesh) for mesh in self.render_meshes]

    @cached_property
    def _browser_vertices(self):
        meshes = self.preview_meshes
        vertex_count = sum(len(mesh.vertices) for mesh in meshes)
        index_count = sum(mesh.faces.size for mesh in meshes)
        vertices = np.empty((vertex_count, 7), dtype="<f4")
        indices = np.empty(index_count, dtype="<u4")
        first_vertex = first_index = 0
        for label, mesh in enumerate(meshes):
            end_vertex = first_vertex + len(mesh.vertices)
            end_index = first_index + mesh.faces.size
            vertices[first_vertex:end_vertex, :3] = mesh.vertices
            vertices[first_vertex:end_vertex, 3:6] = mesh.normals
            vertices[first_vertex:end_vertex, 6] = label
            indices[first_index:end_index] = mesh.faces.reshape(-1) + first_vertex
            first_vertex, first_index = end_vertex, end_index
        return struct.pack("<II", vertex_count, index_count) + vertices.tobytes() + indices.tobytes()

    def browser_mesh(self):
        with self._lock:
            return self._browser_vertices

    def view(self, axis, horizontal, vertical, resolution=820, *, interactive=False):
        with self._lock:
            return self._cached_view(axis, horizontal, vertical, resolution, interactive)

    def _build_view(self, axis, horizontal, vertical, resolution, interactive):
        basis = camera_basis(axis, horizontal, vertical).astype(np.float32)
        meshes = self.preview_meshes if interactive else self.render_meshes
        projected = [(mesh.vertices @ basis.T)[mesh.faces] for mesh in meshes]
        bounds = np.array([(p.min(axis=(0, 1)), p.max(axis=(0, 1))) for p in projected])
        lower = bounds[:, 0].min(axis=0)
        upper = bounds[:, 1].max(axis=0)
        ranges = upper - lower
        scale = (resolution - 4) / float(ranges[:2].max() or 1)
        # Limit cached per-region pixels for unusually dense, overlapping imports.
        region_area = float(np.prod(bounds[:, 1, :2] - bounds[:, 0, :2], axis=1).sum())
        if region_area:
            scale = min(scale, math.sqrt(24_000_000 / region_area))
        origin = lower[:2].astype(np.float64) - 2 / scale
        width, height = np.ceil(ranges[:2] * scale).astype(int) + 4
        layers = tuple(render_layer(coords, lighting(mesh.normals, mesh.faces, mesh.face_normals, basis),
                                    origin, scale, width, height)
                       for coords, mesh in zip(projected, meshes))
        return SurfaceView(origin * self.depth_unit, scale / self.depth_unit, height, width,
                           float(upper[2]), float(ranges[2]) or 1, layers)

    def slice_masks(self, view, direction, axis, positions, active):
        """Project the highlighted surface in front of each translated plane."""
        horizontal, vertical, near = direction
        if not active or abs(near) < 1e-7:
            return
        layers = [view.layers[i] for i in active if view.layers[i].depth.size]
        if not layers:
            return
        left = min(layer.columns.start for layer in layers)
        right = max(layer.columns.stop for layer in layers)
        top = min(layer.rows.start for layer in layers)
        bottom = max(layer.rows.stop for layer in layers)
        depth = np.full((bottom - top, right - left), -np.inf, dtype=np.float32)
        for layer in layers:
            area = depth[layer.rows.start - top:layer.rows.stop - top,
                         layer.columns.start - left:layer.columns.stop - left]
            np.maximum(area, layer.depth, out=area)
        covered = np.isfinite(depth)
        density = view.pixels_per_unit
        origin = view.origin + np.array([left, top]) / density
        x = (origin[0] + (np.arange(right - left) + .5) / density) / self.depth_unit
        y = (origin[1] + (np.arange(bottom - top) + .5) / density) / self.depth_unit
        surface_position = horizontal * x[None, :] + vertical * y[:, None] + near * depth
        sign = math.copysign(1, near)
        rgba = np.zeros((*depth.shape, 4), dtype=np.uint8)
        for index, position in positions:
            offset = (position - self.center[axis]) / self.depth_unit
            in_front = covered & ((surface_position - offset) * sign > abs(near) * 1e-5)
            if in_front.any():
                rgba[:, :, 3] = 237 * in_front
                yield index, origin, (right - left, bottom - top), png_data_uri(rgba)

    def image(self, view, active, colors, opacity, *, dark=False, context_only=False):
        height, width = view.height, view.width
        depth = np.full((height, width), -np.inf, dtype=np.float32)
        canvas = np.zeros((height, width, 4), dtype=np.float32)
        covered = np.zeros((height, width), dtype=bool)
        for index in sorted(active):
            layer = view.layers[index]
            region = layer.rows, layer.columns
            nearest = depth[region] < layer.depth
            rgb = np.array([int(colors[index][i:i + 2], 16) for i in (1, 3, 5)], dtype=np.float32)
            brightness = layer.light[nearest, None] / 255
            canvas[region][nearest] = np.column_stack((rgb * (.34 + .78 * brightness) + 11 * brightness,
                                                       np.ones(len(brightness))))
            depth[region][nearest] = layer.depth[nearest]

        density = np.zeros_like(depth)
        weight = np.zeros_like(depth)
        light = np.zeros_like(depth)
        for index, layer in enumerate(view.layers):
            region = layer.rows, layer.columns
            mask = np.isfinite(layer.depth)
            covered[region] |= mask
            if index in active or opacity == 0:
                continue
            visible = mask & (layer.depth > depth[region] + 1e-6)
            near_weight = np.exp(3 * (layer.depth[visible] - view.near) / view.depth_span)
            light[region][visible] += layer.light[visible] * near_weight
            density[region][visible] += 1
            weight[region][visible] += near_weight

        if opacity:
            shade = np.divide(light, 255 * weight, out=np.zeros_like(light), where=weight > 0)
            layers = np.where(density > 0, 1 + np.log(np.maximum(1, density)), 0)
            layers *= np.where(canvas[:, :, 3] > 0, .44, 1)
            alpha = 1 - (1 - opacity) ** layers
            gray_low = [112, 125, 128] if dark else [119, 127, 131]
            gray_high = [203, 212, 214] if dark else [201, 207, 209]
            tint = np.array(gray_low) + shade[:, :, None] * (np.array(gray_high) - gray_low)
            base_alpha = canvas[:, :, 3] * (1 - alpha)
            total = base_alpha + alpha
            canvas[:, :, :3] = np.divide(canvas[:, :, :3] * base_alpha[:, :, None] + tint * alpha[:, :, None],
                                          total[:, :, None], out=canvas[:, :, :3], where=total[:, :, None] > 0)
            canvas[:, :, 3] = total

        if not context_only:
            # An understated rim keeps the complete silhouette locatable at low opacity.
            padded = np.pad(covered, 1)
            rim = covered & ~(padded[:-2, 1:-1] & padded[2:, 1:-1]
                              & padded[1:-1, :-2] & padded[1:-1, 2:])
            rim &= canvas[:, :, 3] < .29
            canvas[rim] = [144, 158, 162, .29] if dark else [96, 113, 118, .29]

        canvas[:, :, 3] *= 255
        return png_data_uri(np.rint(canvas.clip(0, 255)).astype(np.uint8))
