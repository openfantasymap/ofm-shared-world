// Slippy-map tile maths for geomqtt subscriptions. Pure (unit-tested with node --test).

export function lonToX(lon, z) {
    return Math.floor(((lon + 180) / 360) * 2 ** z);
}

export function latToY(lat, z) {
    const r = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
    return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
}

/** The highest zoom (of those the server publishes) where the bbox spans at most `max` tiles. */
export function pickZoom(bbox, zooms, max = 16) {
    const sorted = [...zooms].sort((a, b) => b - a);
    for (const z of sorted) {
        const t = tilesCovering(bbox, z, max);
        if (t) return z;
    }
    return sorted.at(-1);
}

/** [[x, y], …] covering bbox at zoom z, or null when more than `max`. */
export function tilesCovering([w, s, e, n], z, max = 16) {
    const n2 = 2 ** z;
    const x0 = Math.max(0, lonToX(w, z)), x1 = Math.min(n2 - 1, lonToX(e, z));
    const y0 = Math.max(0, latToY(n, z)), y1 = Math.min(n2 - 1, latToY(s, z));
    const count = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (count > max || count < 1) return null;
    const out = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push([x, y]);
    return out;
}

/** wss://host/mqtt → https://host (geomqtt's HTTP API sits next to the MQTT path). */
export function httpBase(brokerUrl) {
    try {
        const u = new URL(brokerUrl);
        u.protocol = u.protocol === "ws:" ? "http:" : "https:";
        u.pathname = u.pathname.replace(/\/mqtt\/?$/, "");
        return u.toString().replace(/\/+$/, "");
    } catch (_) {
        return "";
    }
}

/** The 1.x default (mqtt.fantasymaps.org:9001) no longer exists. */
export function isLegacyBroker(url) {
    return /^wss?:\/\/mqtt\.fantasymaps\.org(:9001)?\/?$/.test(String(url).trim());
}

/** lat/lng → scene pixels, given the scene's bbox and its rect (padding included). */
export function project(lat, lng, bbox, rect) {
    const [w, s, e, n] = bbox;
    return {
        x: rect.x + ((lng - w) / (e - w)) * rect.width,
        y: rect.y + ((n - lat) / (n - s)) * rect.height
    };
}
