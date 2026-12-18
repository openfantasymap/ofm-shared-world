// The Lilienstern transport: tables (Foundry worlds, each with its GM) meet in the realtime room
// Lilienstern holds for a shared OpenFantasyMap world (GET /tabula/worlds/{world}/room).
//
// * Real time: each table's GM client publishes the table's tokens as its state (world metres,
//   so the server's interest circles filter them); world changes (walls blown up, doors) are
//   ordered events every table applies to its own scene of the same place.
// * Turns: the same room, but moves and changes are submitted per turn and applied when the turn
//   closes; opening and closing are claims (first come wins), resolution is the same fold of the
//   ordered events on every table (turns.js).
//
// Players' clients join the same room (with the ticket the GM stored in a world setting) to see
// the ghosts; only the GM's client publishes and changes walls.

import { WorldRoom, randomPeerToken } from "./lil-room.js";
import { fromMetres, interestFor, lonLatToPx, metresPerPx, packState, pxToLonLat, sameSegment, toMetres, unpackState } from "./geo.js";
import { canClose, foldTurn, initialTurns, positionsAfter } from "./turns.js";

const MODULE_ID = "ofm-shared-world";
const L = (k, d) => (d ? game.i18n.format(`OFMSW.${k}`, d) : game.i18n.localize(`OFMSW.${k}`));
const get = (k) => game.settings.get(MODULE_ID, k);

function sceneRect() {
    const r = canvas?.dimensions?.sceneRect;
    return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
}

export class LilTransport {
    constructor(sw) {
        this.sw = sw;
        this.room = null;
        this.world = null;
        this.turns = initialTurns();
        this.pending = []; // changes waiting for the turn (turns mode)
        this.byPeer = new Map(); // peer id → table id
        this.ghostsOf = new Map(); // table id → Set(ghost ids)
        this.publishTimer = null;
    }

    get mode() { return get("MODE"); }

    /** This table: the world's id (made once by the GM), or a per-browser override for tests. */
    get table() {
        let o = null;
        try { o = localStorage.getItem(`${MODULE_ID}.table`); } catch (_) { /* none */ }
        return o || get("TABLE_ID") || game.world.id;
    }

    /** Does this client speak for its table: a GM, the first active one (or a test override). */
    get speaker() {
        if (!game.user.isGM) return false;
        let o = null;
        try { o = localStorage.getItem(`${MODULE_ID}.table`); } catch (_) { /* none */ }
        if (o) return true;
        const first = game.users.filter((u) => u.isGM && u.active).sort((a, b) => a.id.localeCompare(b.id))[0];
        return first?.id === game.user.id;
    }

    async start() {
        if (game.user.isGM && !get("TABLE_ID")) {
            await game.settings.set(MODULE_ID, "TABLE_ID", `${game.world.id}-${foundry.utils.randomID(4)}`);
        }
        Hooks.on("updateToken", () => this._schedulePublish());
        Hooks.on("createToken", () => this._schedulePublish());
        Hooks.on("deleteToken", () => this._schedulePublish());
        Hooks.on("updateWall", (doc, change, options) => this._onWallUpdate(doc, change, options));
        Hooks.on("ofmSharedWorldChange", (p) => this._onLocalChange(p));
        this.sw._setStatus("connecting");
    }

    /* ------------------------------------------------------------ the room */

    async onScene(rec) {
        if (!rec) return this._leave();
        if (this.room && this.world === rec.world) {
            this._interest(rec);
            this._schedulePublish();
            return;
        }
        this._leave();
        this.world = rec.world;
        let info = (get("LIL_ROOMS") ?? {})[rec.world] ?? null;
        if (!info && game.user.isGM) info = await this._fetchRoom(rec.world);
        if (!info) {
            this.sw._setStatus("off");
            if (!game.user.isGM) console.log(`${MODULE_ID} | waiting for the GM to open ${rec.world}'s room`);
            return;
        }
        await this._join(info, rec);
    }

    async _fetchRoom(world) {
        const server = String(get("LIL_SERVER") || "").replace(/\/+$/, "");
        const tabula = game.modules.get("tabula-foundry")?.active ? (() => { try { return game.settings.get("tabula-foundry", "token"); } catch (_) { return ""; } })() : "";
        const token = tabula || get("LIL_TOKEN");
        if (!token) {
            this.sw._fail(L("Lil.noToken"));
            return null;
        }
        try {
            const r = await fetch(`${server}/tabula/worlds/${encodeURIComponent(world)}/room`, { headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
            const body = await r.json().catch(() => ({}));
            if (!r.ok) {
                this.sw._fail(L("Lil.roomRefused", { status: r.status, why: body.why ?? body.code ?? "" }));
                return null;
            }
            const info = { room: body.room, ticket: body.ticket ?? null, at: Date.now() };
            const all = { ...(get("LIL_ROOMS") ?? {}), [world]: info };
            await game.settings.set(MODULE_ID, "LIL_ROOMS", all);
            return info;
        } catch (err) {
            this.sw._fail(L("Error.connect", { url: server, detail: err?.message ?? err }));
            return null;
        }
    }

    async _join(info, rec) {
        const server = String(get("LIL_SERVER") || "").replace(/\/+$/, "");
        let peer = get("PEER_TOKEN");
        if (!peer) { peer = randomPeerToken(); await game.settings.set(MODULE_ID, "PEER_TOKEN", peer); }
        const room = new WorldRoom({
            url: `${server.replace(/^http/, "ws")}/rt`, ticket: info.ticket, room: info.room, token: peer,
            name: `${game.world.title}`.slice(0, 18) + (game.user.isGM ? "" : `·${game.user.name}`.slice(0, 6)),
            color: game.user.color?.css ?? String(game.user.color ?? "#2a5d84")
        });
        this.room = room;
        this.turns = initialTurns();
        room.on("event", (e) => this._onEvent(e));
        room.on("state", (id, s) => this._onState(id, s));
        room.on("presence", (p) => { if (p.on === false) this._dropPeer(p.id); });
        room.on("lost", () => this.sw._setStatus("connecting"));
        room.on("back", () => { this.sw._setStatus("online"); this._schedulePublish(); });
        room.on("ended", () => this._ended(rec));
        try {
            await room.connect();
        } catch (err) {
            this.room = null;
            if (["no-room", "forbidden"].includes(err.code) && game.user.isGM) {
                // the room ended (rooms live a day at most): ask for the world's room again
                const fresh = await this._fetchRoom(rec.world);
                if (fresh && fresh.room !== info.room) return this._join(fresh, rec);
            }
            this.sw._fail(L("Lil.joinFailed", { why: err.message }));
            return;
        }
        this.sw._setStatus("online");
        this._interest(rec);
        this._schedulePublish();
    }

    async _ended(rec) {
        this._leave();
        if (game.user.isGM) {
            const fresh = await this._fetchRoom(rec.world);
            if (fresh) await this._join(fresh, rec);
        }
    }

    _leave() {
        try { this.room?.close(); } catch (_) { /* gone */ }
        this.room = null;
        this.world = null;
        this.byPeer.clear();
        this.ghostsOf.clear();
    }

    _interest(rec) {
        this.rec = rec;
        this.room?.subscribe(interestFor(rec.bbox));
    }

    /* ------------------------------------------------------------ tokens */

    _tokens() {
        const rect = sceneRect();
        if (!rect || !this.rec) return [];
        const owned = (t) => Object.entries(t.actor?.ownership ?? {}).some(([u, l]) => u !== "default" && l >= 3 && !game.users.get(u)?.isGM);
        return canvas.scene.tokens.filter((t) => !t.hidden)
            .sort((a, b) => Number(owned(b)) - Number(owned(a)))
            .map((t) => {
                const cx = t.x + (t.width * canvas.grid.size) / 2, cy = t.y + (t.height * canvas.grid.size) / 2;
                const ll = pxToLonLat(cx, cy, this.rec.bbox, rect);
                const m = toMetres(ll.lng, ll.lat);
                return { id: t.id, x: m.x, y: m.y, n: t.name };
            });
    }

    /** The table's state: its tokens in real time; in turns mode only where it is (presence). */
    _schedulePublish() {
        if (!this.speaker || !this.room) return;
        clearTimeout(this.publishTimer);
        this.publishTimer = setTimeout(() => {
            if (!this.rec) return;
            const c = interestFor(this.rec.bbox);
            this.room?.publish(packState(this.table, c, this.mode === "realtime" ? this._tokens() : []));
        }, 150);
    }

    _onState(peerId, s) {
        if (!s?.tb || s.tb === this.table || !this.rec) return;
        this.byPeer.set(peerId, s.tb);
        if (this.mode === "realtime") this._showTable(s.tb, unpackState(s));
    }

    _showTable(tb, tokens) {
        const keep = new Set();
        for (const t of tokens) {
            const ll = fromMetres(t.x, t.y);
            const id = `${tb}:${t.id}`;
            keep.add(id);
            this.sw.ghostLayer.upsert(id, ll.lat, ll.lng, { name: t.name ?? undefined, table: tb });
        }
        for (const id of this.ghostsOf.get(tb) ?? []) if (!keep.has(id)) this.sw.ghostLayer.remove(id);
        this.ghostsOf.set(tb, keep);
    }

    _dropPeer(peerId) {
        const tb = this.byPeer.get(peerId);
        if (!tb) return;
        this.byPeer.delete(peerId);
        if ([...this.byPeer.values()].includes(tb)) return; // another client of that table is here
        for (const id of this.ghostsOf.get(tb) ?? []) this.sw.ghostLayer.remove(id);
        this.ghostsOf.delete(tb);
    }

    /* ------------------------------------------------------------ world changes */

    /** ofm-blastzone (and others) changed the world on this table. */
    _onLocalChange({ event, scene } = {}) {
        if (!event || event.remote || !this.speaker || !this.room || scene?.id !== canvas.scene?.id || !this.rec) return;
        if (event.type !== "blast" || !Array.isArray(event.polygon)) return;
        const rect = sceneRect();
        const polygon = event.polygon.map(([x, y]) => { const ll = pxToLonLat(x, y, this.rec.bbox, rect); return [ll.lng, ll.lat]; });
        this._change({ kind: "blast", world: this.rec.world, polygon });
    }

    _onWallUpdate(doc, change, options) {
        if (!("ds" in (change ?? {})) || options?.ofmRemote || !this.speaker || !this.room || doc.parent?.id !== canvas.scene?.id || !this.rec) return;
        const rect = sceneRect();
        const a = pxToLonLat(doc.c[0], doc.c[1], this.rec.bbox, rect), b = pxToLonLat(doc.c[2], doc.c[3], this.rec.bbox, rect);
        this._change({ kind: "door", world: this.rec.world, c: [a.lng, a.lat, b.lng, b.lat], ds: change.ds });
    }

    _change(change) {
        if (this.mode === "turns") {
            this.pending.push(change);
            ui.notifications.info(L("Turn.held"));
            return;
        }
        this.room.send("world", { tb: this.table, ...change });
    }

    /**
     * Apply changes carried by event `e` to this scene once: a table that joins late gets the
     * room's past events, and the scene remembers (flag) the last event of that room it applied.
     */
    async _applyOnce(e, changes) {
        const scene = canvas.scene;
        if (!this.speaker || !scene || !this.room) return;
        const mark = scene.getFlag(MODULE_ID, "applied") ?? {};
        if (mark.room === this.room.room && Number(mark.seq) >= e.seq) return;
        for (const c of changes) await this._apply(c, c.tb);
        if (changes.some((c) => c.tb !== this.table && c.world === this.rec?.world)) {
            await scene.setFlag(MODULE_ID, "applied", { room: this.room.room, seq: e.seq });
        }
    }

    async _apply(change, fromTable) {
        if (!this.speaker || !this.rec || change.world !== this.rec.world || fromTable === this.table) return;
        const rect = sceneRect();
        const scene = canvas.scene;
        if (change.kind === "blast" && Array.isArray(change.polygon)) {
            const api = game.modules.get("ofm-blastzone")?.api;
            if (!api?.blastPolygon) return;
            const poly = change.polygon.map(([lng, lat]) => { const p = lonLatToPx(lng, lat, this.rec.bbox, rect); return [p.x, p.y]; });
            await api.blastPolygon(scene, poly, { remote: true });
        } else if (change.kind === "door" && Array.isArray(change.c)) {
            const a = lonLatToPx(change.c[0], change.c[1], this.rec.bbox, rect), b = lonLatToPx(change.c[2], change.c[3], this.rec.bbox, rect);
            const tol = 0.5 / Math.max(metresPerPx(this.rec.bbox, rect), 1e-6);
            const wall = scene.walls.find((w) => w.door && sameSegment(w.c, [a.x, a.y, b.x, b.y], tol));
            if (wall && wall.ds !== change.ds) await wall.update({ ds: change.ds }, { ofmRemote: true });
        }
    }

    /* ------------------------------------------------------------ events and turns */

    async _onEvent(e) {
        const d = e.data ?? {};
        if (d.tb && e.from && d.tb !== this.table) this.byPeer.set(e.from, d.tb);
        if (e.type === "world") return this._applyOnce(e, [d]);
        if (!e.type?.startsWith("turn-")) return;
        const before = this.turns;
        this.turns = foldTurn(this.turns, e);
        if (this.turns === before) return;
        Hooks.callAll("ofmSharedWorldTurn", this.turnStatus());
        if (e.type === "turn-open") {
            this.pending = [];
            ui.notifications.info(L("Turn.opened", { n: d.n }));
        }
        if (e.type === "turn-close") {
            const result = this.turns.resolved.at(-1);
            for (const [tb, pos] of Object.entries(positionsAfter(result))) {
                if (tb === this.table) continue;
                this._showTable(tb, Object.entries(pos).map(([id, p]) => ({ id, x: p.x, y: p.y, name: p.name })));
            }
            const changes = Object.entries(result.submits).flatMap(([tb, s]) => (s.changes ?? []).map((c) => ({ ...c, tb })));
            await this._applyOnce(e, changes);
            ui.notifications.info(L("Turn.closed", { n: d.n, tables: result.tables.length }));
        }
        this._maybeClose();
    }

    /** Tables present in the room (by the states and submits seen). */
    presentTables() {
        const tables = new Set([this.table]);
        for (const [peer, tb] of this.byPeer) if (this.room?.peers.get(peer)?.on !== false) tables.add(tb);
        return [...tables];
    }

    turnStatus() {
        const o = this.turns.open;
        return { mode: this.mode, last: this.turns.last, open: o ? { n: o.n, deadline: o.deadline, submitted: Object.keys(o.submits) } : null, table: this.table };
    }

    async openTurn() {
        if (!this.room || this.turns.open) return false;
        const n = this.turns.last + 1;
        const { ok } = await this.room.claim(`turn:${n}`);
        if (ok) this.room.send("turn-open", { n, deadline: Math.round(this.room.now() + get("TURN_SECONDS") * 1000), tb: this.table });
        return ok;
    }

    submitTurn() {
        const o = this.turns.open;
        if (!this.room || !o) return false;
        const moves = this._tokens().map((t) => [t.id, Math.round(t.x), Math.round(t.y), t.n]);
        this.room.send("turn-submit", { n: o.n, tb: this.table, moves: moves.slice(0, 40), changes: this.pending.slice(0, 20) });
        return true;
    }

    async closeTurn(force = false) {
        const o = this.turns.open;
        if (!this.room || !o || (!force && !canClose(this.turns, this.presentTables(), this.room.now()))) return false;
        const { ok } = await this.room.claim(`close:${o.n}`);
        if (ok) this.room.send("turn-close", { n: o.n, tb: this.table });
        return ok;
    }

    _maybeClose() {
        clearTimeout(this.closeTimer);
        if (!this.speaker || !this.turns.open) return;
        if (canClose(this.turns, this.presentTables(), this.room.now())) { this.closeTurn(); return; }
        const wait = (this.turns.open.deadline ?? Infinity) - this.room.now();
        if (Number.isFinite(wait)) this.closeTimer = setTimeout(() => this._maybeClose(), Math.max(1000, wait + 200));
    }

    /** The GM's one button: open a turn, submit this table's, or close it when it may. */
    async turnButton() {
        if (!this.room) return ui.notifications.warn(L("Lil.notConnected"));
        const o = this.turns.open;
        if (!o) return this.openTurn();
        if (!o.submits[this.table]) return this.submitTurn();
        if (!(await this.closeTurn())) ui.notifications.info(L("Turn.waiting", { n: o.n }));
    }
}
