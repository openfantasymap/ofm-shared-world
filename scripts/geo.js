// Shared-world geometry, pure (unit-tested): lon/lat ↔ scene pixels ↔ "world metres".
//
// World metres: a plain equirectangular grid in metres (x east, y north) used on the realtime
// state channel, so Lilienstern's interest circles (`sub {x, y, r}`) are in metres. Every table
// uses the same grid for the same world, whatever its scene.

export const M_LAT = 110574;
export const M_LON = 111320;

export function toMetres(lng, lat) {
    return { x: lng * M_LON, y: lat * M_LAT };
}

export function fromMetres(x, y) {
    return { lng: x / M_LON, lat: y / M_LAT };
}

/** scene pixels (canvas coordinates) → lon/lat, for a scene with bbox [w,s,e,n] drawn in rect. */
export function pxToLonLat(px, py, bbox, rect) {
    const [w, s, e, n] = bbox;
    return {
        lng: w + ((px - rect.x) / rect.width) * (e - w),
        lat: n - ((py - rect.y) / rect.height) * (n - s)
    };
}

export function lonLatToPx(lng, lat, bbox, rect) {
    const [w, s, e, n] = bbox;
    return {
        x: rect.x + ((lng - w) / (e - w)) * rect.width,
        y: rect.y + ((n - lat) / (n - s)) * rect.height
    };
}

/** Metres per scene pixel along x (for tolerances). */
export function metresPerPx(bbox, rect) {
    const [w, s, e, n] = bbox;
    const lat = (s + n) / 2;
    return ((e - w) * M_LON * Math.cos((lat * Math.PI) / 180)) / rect.width;
}

/** The interest circle for a scene: its centre in world metres and a radius covering it twice. */
export function interestFor(bbox) {
    const [w, s, e, n] = bbox;
    const c = toMetres((w + e) / 2, (s + n) / 2);
    const a = toMetres(w, s), b = toMetres(e, n);
    const r = Math.max(200, Math.hypot(b.x - a.x, b.y - a.y));
    return { x: Math.round(c.x), y: Math.round(c.y), r: Math.round(r) };
}

/**
 * A table's tokens packed in one state (Lilienstern: at most 512 bytes): the scene centre in
 * world metres (for interest) and each token as [id, dx, dy] metres from it, rounded.
 * Tokens beyond what fits are left out (the caller sorts them: player tokens first).
 */
export function packState(table, centre, tokens, maxBytes = 500) {
    const s = { x: Math.round(centre.x), y: Math.round(centre.y), tb: table, t: [] };
    for (const tok of tokens) {
        const entry = [String(tok.id).slice(0, 16), Math.round(tok.x - centre.x), Math.round(tok.y - centre.y)];
        if (tok.n) entry.push(String(tok.n).slice(0, 14));
        s.t.push(entry);
        if (JSON.stringify(s).length > maxBytes) { s.t.pop(); s.more = true; break; }
    }
    return s;
}

/** Back from a state: [{id, x, y, name}] in world metres. */
export function unpackState(s) {
    if (!s || !Array.isArray(s.t) || !Number.isFinite(s.x) || !Number.isFinite(s.y)) return [];
    return s.t.filter((e) => Array.isArray(e) && Number.isFinite(e[1]) && Number.isFinite(e[2]))
        .map((e) => ({ id: String(e[0]), x: s.x + e[1], y: s.y + e[2], name: e[3] ?? null }));
}

/** Two segments match when their ends are within `tol` (either direction). */
export function sameSegment(a, b, tol) {
    const d = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
    const a1 = [a[0], a[1]], a2 = [a[2], a[3]], b1 = [b[0], b[1]], b2 = [b[2], b[3]];
    return (d(a1, b1) <= tol && d(a2, b2) <= tol) || (d(a1, b2) <= tol && d(a2, b1) <= tol);
}
