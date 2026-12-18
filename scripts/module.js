// FantasyMaps Shared World: a geomqtt client. On a scene made from a FantasyMaps map (flags
// from ofm-map-canvas), it shows what other tables have in the same place as "ghosts".
// mqtt.js is loaded by module.json "scripts" (it sets window.mqtt).

import { GhostLayer, sceneRecord } from './ghost-layer.js';
import { tilesCovering, pickZoom, httpBase, isLegacyBroker } from './tiles.js';
import { LilTransport } from './lilienstern.js';

const MODULE_ID = "ofm-shared-world";
export const DEFAULT_BROKER_URL = "wss://geomqtt.fantasymaps.org/mqtt";

const L = (k, d) => (d ? game.i18n.format(`OFMSW.${k}`, d) : game.i18n.localize(`OFMSW.${k}`));

function getSetting(key) {
    return game.settings.get(MODULE_ID, key);
}

class SharedWorld {
    constructor() {
        this.client = null;
        this.license = null;
        this.status = "off";
        this.subscriptions = new Set();
        this.ghostLayer = new GhostLayer();
        this.zooms = null;
        this.warned = false;

        Hooks.once('init', () => SharedWorld.registerSettings());
        Hooks.once('ready', () => this.onReady());
        Hooks.on('canvasReady', () => this.onCanvasReady());
        Hooks.on('canvasTearDown', () => this.ghostLayer.detach());
    }

    static registerSettings() {
        const reg = (key, data) => game.settings.register(MODULE_ID, key, {
            name: `OFMSW.Settings.${key}.Name`, hint: `OFMSW.Settings.${key}.Hint`, config: true, ...data
        });
        reg('LICENSE', { scope: 'world', type: String, default: "", requiresReload: true });
        reg('BROKER_URL', { scope: 'world', type: String, default: DEFAULT_BROKER_URL, requiresReload: true });
        reg('SHOW_LABELS', { scope: 'client', type: Boolean, default: true, requiresReload: true });
        reg('TRANSPORT', {
            scope: 'world', type: String, default: 'mqtt', requiresReload: true,
            choices: { mqtt: 'OFMSW.Settings.TRANSPORT.mqtt', lilienstern: 'OFMSW.Settings.TRANSPORT.lilienstern' }
        });
        reg('LIL_SERVER', { scope: 'world', type: String, default: 'https://lilienstern.fantasymaps.org', requiresReload: true });
        reg('MODE', {
            scope: 'world', type: String, default: 'realtime', requiresReload: true,
            choices: { realtime: 'OFMSW.Settings.MODE.realtime', turns: 'OFMSW.Settings.MODE.turns' }
        });
        reg('TURN_SECONDS', { scope: 'world', type: Number, default: 120, range: { min: 15, max: 3600, step: 15 } });
        const hidden = (key, scope, type, def, extra = {}) => game.settings.register(MODULE_ID, key, { scope, config: false, type, default: def, ...extra });
        hidden('TABLE_ID', 'world', String, '');
        // { world: {room, ticket, at} }: the GM fetches them, every client of this world joins with them
        hidden('LIL_ROOMS', 'world', Object, {}, { onChange: () => { if (!game.user.isGM) game.modules.get(MODULE_ID)?.api?.sharedWorld?.onCanvasReady(); } });
        hidden('PEER_TOKEN', 'client', String, '');
        // a sign-in token when Tabula for Foundry is not signed in (tests, dev servers)
        hidden('LIL_TOKEN', 'client', String, '');
    }

    async onReady() {
        const mod = game.modules.get(MODULE_ID);
        if (mod) {
            mod.api = {
                GhostLayer,
                ghostLayer: this.ghostLayer,
                onGhostClick: (fn) => this.ghostLayer.onClick(fn),
                sharedWorld: this,
                status: () => this.status,
                /** Ask ofm-map-canvas to remake a scene (same frame). */
                updateScene: (sceneId, opts = {}) => Hooks.callAll('ofmSharedWorldUpdateScene', { sceneId, ...opts })
            };
        }
        this.ghostLayer.showLabels = getSetting("SHOW_LABELS");

        if (getSetting("TRANSPORT") === "lilienstern") {
            this.lil = new LilTransport(this);
            if (mod?.api) {
                mod.api.transport = "lilienstern";
                mod.api.lil = this.lil;
                mod.api.turns = {
                    status: () => this.lil.turnStatus(),
                    open: () => this.lil.openTurn(),
                    submit: () => this.lil.submitTurn(),
                    close: (force) => this.lil.closeTurn(force),
                    next: () => this.lil.turnButton()
                };
                mod.api.publish = (type, data) => this.lil.room?.send("world", { tb: this.lil.table, kind: type, ...data });
            }
            await this.lil.start();
            this.onCanvasReady();
            return;
        }

        // The 1.x default broker is gone: move worlds still on it to the live one.
        let url = getSetting("BROKER_URL") || DEFAULT_BROKER_URL;
        if (isLegacyBroker(url)) {
            url = DEFAULT_BROKER_URL;
            if (game.user.isGM) await game.settings.set(MODULE_ID, "BROKER_URL", url);
        }
        this.url = url;
        this.license = getSetting("LICENSE") || null;
        if (!this.license) {
            this._setStatus("off");
            console.log(`${MODULE_ID} | no table key set: shared world off`);
            return;
        }
        if (typeof globalThis.mqtt?.connect !== "function") {
            this._fail(L("Error.noLibrary"));
            return;
        }
        this._loadConfig(url);
        try {
            this.client = mqtt.connect(url, {
                clientId: `ofm-${this.license}-${game.user.id}-${Date.now().toString(36)}`,
                reconnectPeriod: 15000,
                connectTimeout: 15000
            });
        } catch (err) {
            this._fail(L("Error.connect", { url, detail: err?.message ?? err }));
            return;
        }
        this._setStatus("connecting");
        this.client.on("connect", () => {
            this._setStatus("online");
            if (this.warned && game.user.isGM) ui.notifications.info(L("Status.back"));
            this.warned = false;
            this.subscriptions.clear();
            this.onCanvasReady();
        });
        this.client.on("message", (topic, payload) => this.onMqttMessage(topic, payload));
        this.client.on("error", (err) => this._fail(L("Error.connect", { url, detail: err?.message ?? err })));
        this.client.on("offline", () => this._fail(L("Error.offline", { url })));
    }

    async _loadConfig(url) {
        try {
            const res = await fetch(`${httpBase(url)}/config`, { headers: { accept: "application/json" } });
            if (res.ok) this.zooms = (await res.json()).zooms ?? null;
        } catch (_) { /* subscriptions fall back to the default zooms */ }
    }

    _setStatus(s) {
        this.status = s;
        Hooks.callAll("ofmSharedWorldStatus", s);
    }

    /** Tell the GM once (not on every reconnect attempt) that the broker is down. */
    _fail(message) {
        this._setStatus("down");
        console.warn(`${MODULE_ID} | ${message}`);
        if (!this.warned && game.user.isGM) ui.notifications.warn(message);
        this.warned = true;
    }

    onCanvasReady() {
        this.ghostLayer.detach();
        this._unsubscribeAll();
        const scene = canvas?.scene;
        if (!scene) return;
        const rec = sceneRecord(scene);
        if (!rec) { this.lil?.onScene(null); return; }
        this.ghostLayer.attach(scene, rec);
        if (this.lil) {
            this.lil.onScene(rec);
            return;
        }
        this._subscribeArea(rec.world, rec.bbox);
    }

    /** Subscribe to the tiles under the scene at one zoom (each point is published at every zoom). */
    _subscribeArea(world, bbox) {
        if (!this.client?.connected) return;
        const zoom = pickZoom(bbox, this.zooms ?? [6, 7, 8, 9, 10, 11, 12]);
        const tiles = tilesCovering(bbox, zoom, 16);
        if (tiles) for (const [x, y] of tiles) this._subscribe(`geo/${world}/${zoom}/${x}/${y}`);
        else this._subscribe(`geo/${world}/${zoom}/+/+`);
        this._subscribe(`objects/+`);
    }

    _subscribe(topic) {
        if (this.subscriptions.has(topic)) return;
        this.client.subscribe(topic, (err) => {
            if (err) console.error(`${MODULE_ID} | subscribe ${topic}`, err);
        });
        this.subscriptions.add(topic);
    }

    _unsubscribeAll() {
        if (this.client?.connected) {
            for (const topic of this.subscriptions) {
                try { this.client.unsubscribe(topic); } catch (_) { /* gone */ }
            }
        }
        this.subscriptions.clear();
    }

    onMqttMessage(topic, payload) {
        let msg;
        try { msg = JSON.parse(payload.toString()); } catch (_) { return; }
        if (topic.startsWith("geo/")) this._handleGeoEvent(topic, msg);
        else if (topic.startsWith("objects/")) this._handleObjectEvent(topic, msg);
    }

    // geo/<world>/<z>/<x>/<y> — {op, id, lat, lng, attrs?, ts}
    _handleGeoEvent(topic, msg) {
        if (!msg || !msg.op || !msg.id) return;
        if (msg.attrs?.client && msg.attrs.client === this.license) return; // our own echo
        switch (msg.op) {
            case "snapshot":
            case "add":
            case "move":
                if (typeof msg.lat === "number" && typeof msg.lng === "number") {
                    this.ghostLayer.upsert(msg.id, msg.lat, msg.lng, msg.attrs ?? {});
                }
                break;
            case "remove":
                this.ghostLayer.remove(msg.id);
                break;
            case "attr":
                if (msg.attrs) {
                    const g = this.ghostLayer.ghosts.get(msg.id);
                    if (g) this.ghostLayer.upsert(msg.id, g.lastLatLng.lat, g.lastLatLng.lng, msg.attrs);
                }
                break;
        }
    }

    // objects/<obid> — {op, id, attrs?, ts}
    _handleObjectEvent(topic, msg) {
        if (!msg || !msg.id) return;
        if (msg.op === "delete") {
            this.ghostLayer.remove(msg.id);
            return;
        }
        const g = this.ghostLayer.ghosts.get(msg.id);
        if (!g || !msg.attrs) return;
        g.attrs = { ...g.attrs, ...msg.attrs };
        this.ghostLayer._applyInteractivity(g, msg.id);
        if (msg.attrs.name && g.label) {
            try { g.label.text = String(msg.attrs.name); } catch (_) { /* destroyed */ }
        }
    }
}

// Turns mode: the GM's button in the token controls (open, submit, or close the shared turn).
Hooks.on("getSceneControlButtons", (controls) => {
    if (!game.user?.isGM || game.settings.get(MODULE_ID, "TRANSPORT") !== "lilienstern" || game.settings.get(MODULE_ID, "MODE") !== "turns") return;
    const tool = { name: "ofmSharedTurn", title: "OFMSW.Turn.button", icon: "fas fa-hourglass-half", button: true, visible: true };
    const run = () => game.modules.get(MODULE_ID)?.api?.turns?.next();
    if (Array.isArray(controls)) controls.find((c) => c.name === "token")?.tools.push({ ...tool, onClick: run });
    else if (controls.tokens?.tools) controls.tokens.tools[tool.name] = { ...tool, order: 99, onChange: run };
});

new SharedWorld();
