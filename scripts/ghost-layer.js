const DEFAULT_ICON_SIZE = 40;
const DEFAULT_LABEL_STYLE = {
    fill: 0xffffff,
    fontSize: 14,
    fontFamily: "Signika, sans-serif",
    stroke: 0x000000,
    strokeThickness: 3,
    align: "center"
};

import { project } from './tiles.js';

// PIXI v7 (Foundry v12) takes (text, style); v8 (v13) takes ({text, style}). Passing an object to
// v7 does not throw: it shows "[object Object]". So pick by version.
function makePixiText(text, style) {
    const major = Number(String(PIXI.VERSION ?? "7").split(".")[0]);
    return major >= 8 ? new PIXI.Text({ text, style }) : new PIXI.Text(text, style);
}

/** A steady colour per table (or ghost) id. */
function colourOf(key) {
    let h = 0;
    for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const hue = h % 360;
    const c = (n) => { const k = (n + hue / 30) % 12; return Math.round(255 * (0.5 - 0.4 * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
    return (c(0) << 16) | (c(8) << 8) | c(4);
}

/** A scene's FantasyMaps record: ofm-map-canvas 2 flags, or the 1.x ones. */
export function sceneRecord(scene) {
    const f = scene?.flags ?? {};
    const v2 = f["ofm-map-canvas"];
    if (v2?.world && Array.isArray(v2.bbox)) return { world: v2.world, bbox: v2.bbox.map(Number) };
    const n = f.ofm ?? {};
    const world = n.world ?? f.ofmWorld ?? null;
    const bbox = n.bbox ?? f.ofmBbox ?? null;
    if (!world || !Array.isArray(bbox) || bbox.length !== 4) return null;
    return { world, bbox: bbox.map(Number) };
}

/** Where the scene's map is on the canvas (Foundry adds padding around it). */
function sceneRect(scene) {
    const d = canvas?.dimensions;
    if (d?.sceneRect) return { x: d.sceneRect.x, y: d.sceneRect.y, width: d.sceneRect.width, height: d.sceneRect.height };
    if (d) return { x: d.sceneX ?? 0, y: d.sceneY ?? 0, width: d.sceneWidth ?? scene.width, height: d.sceneHeight ?? scene.height };
    return { x: 0, y: 0, width: scene.width, height: scene.height };
}

export class GhostLayer {
    constructor() {
        this.container = null;
        this.ghosts = new Map();
        this.scene = null;
        this.bbox = null;
        this.world = null;
        this.clickHandlers = new Set();
        this.showLabels = true;
    }

    attach(scene, flags) {
        this.detach();
        if (!flags?.world || !flags?.bbox) return false;
        this.scene = scene;
        this.world = flags.world;
        this.bbox = flags.bbox;

        this.container = new PIXI.Container();
        this.container.name = "ofm-shared-world-ghosts";
        this.container.eventMode = "passive";
        this.container.sortableChildren = true;
        this.container.zIndex = 900;

        // the interface group (drawings, rulers) moves with the canvas and draws above tokens
        (canvas.interface ?? canvas.stage).addChild(this.container);
        return true;
    }

    detach() {
        if (this.container) {
            try { this.container.parent?.removeChild(this.container); } catch (_) {}
            try { this.container.destroy({ children: true }); } catch (_) {}
        }
        this.container = null;
        this.ghosts.clear();
        this.scene = null;
        this.world = null;
        this.bbox = null;
    }

    onClick(fn) {
        this.clickHandlers.add(fn);
        return () => this.clickHandlers.delete(fn);
    }

    _emitClick(payload, event) {
        for (const fn of this.clickHandlers) {
            try { fn(payload, event); } catch (err) { console.error("ofm-shared-world | ghost click handler", err); }
        }
        Hooks.callAll("ofmSharedWorldGhostClick", payload, event);
    }

    upsert(id, lat, lng, attrs = {}) {
        if (!this.container) return;
        const { x, y } = project(lat, lng, this.bbox, sceneRect(this.scene));

        let g = this.ghosts.get(id);
        if (!g) {
            g = this._createGhost(id, attrs);
            if (!g) return;
            this.ghosts.set(id, g);
            this.container.addChild(g.sprite);
            if (g.label) this.container.addChild(g.label);
        } else {
            g.attrs = { ...g.attrs, ...attrs };
            this._applyInteractivity(g, id);
            if (attrs.name && g.label) {
                try { g.label.text = attrs.name; } catch (_) {}
            }
        }

        g.sprite.position.set(x, y);
        if (g.label) g.label.position.set(x, y - (g.sprite.height / 2) - 4);
        g.lastLatLng = { lat, lng };
    }

    remove(id) {
        const g = this.ghosts.get(id);
        if (!g) return;
        try { g.sprite.destroy(); } catch (_) {}
        try { g.label?.destroy(); } catch (_) {}
        this.ghosts.delete(id);
    }

    _createGhost(id, attrs) {
        let sprite;
        const textureUrl = attrs.texture?.src ?? attrs.texture ?? attrs.icon ?? null;
        // a ghost is about a token's size on this scene's grid
        const size = attrs.size ?? Math.max(DEFAULT_ICON_SIZE, Math.round((canvas?.grid?.size ?? 100) * 0.8));
        if (textureUrl) {
            try { sprite = PIXI.Sprite.from(textureUrl); } catch (_) { sprite = null; }
        }
        if (sprite) {
            sprite.anchor.set(0.5, 0.5);
            sprite.width = size;
            sprite.height = size;
        } else {
            // no picture: a translucent disc in the other table's colour, with a ring
            const colour = colourOf(attrs.table ?? attrs.client ?? id);
            sprite = new PIXI.Graphics();
            const ring = Math.max(2, size * 0.06);
            if (Number(String(PIXI.VERSION ?? "7").split(".")[0]) >= 8) {
                sprite.circle(0, 0, size / 2).fill({ color: colour, alpha: 0.55 }).stroke({ width: ring, color: 0xffffff, alpha: 0.9 });
            } else {
                sprite.lineStyle(ring, 0xffffff, 0.9);
                sprite.beginFill(colour, 0.55);
                sprite.drawCircle(0, 0, size / 2);
                sprite.endFill();
            }
        }
        sprite.alpha = attrs.alpha ?? 0.9;
        sprite.zIndex = 10;

        let label = null;
        if (attrs.name && this.showLabels) {
            label = makePixiText(String(attrs.name), { ...DEFAULT_LABEL_STYLE, fontSize: Math.max(14, Math.round(size * 0.28)) });
            label.anchor.set(0.5, 1);
            label.zIndex = 11;
        }

        const g = { sprite, label, attrs };
        this._applyInteractivity(g, id);
        return g;
    }

    _applyInteractivity(g, id) {
        const interactive = Boolean(g.attrs?.interactive);
        if (interactive) {
            g.sprite.eventMode = "static";
            g.sprite.cursor = "pointer";
            if (!g.sprite._ofmClickBound) {
                g.sprite.on("pointerdown", (event) => {
                    this._emitClick({
                        id,
                        attrs: g.attrs,
                        world: this.world,
                        scene: this.scene,
                        lat: g.lastLatLng?.lat,
                        lng: g.lastLatLng?.lng
                    }, event);
                });
                g.sprite._ofmClickBound = true;
            }
        } else {
            g.sprite.eventMode = "none";
            g.sprite.cursor = "default";
        }
    }
}
