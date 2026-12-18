// A small client for Lilienstern's realtime rooms (protocol: lilienstern docs/REALTIME.md),
// written for this module: join a room with a ticket, publish one state, subscribe to an
// interest circle, send and receive ordered events, claim resources, follow the server clock,
// and reconnect by itself (asking for the events it missed). Works in browsers and Node 22.

const BACKOFF = [500, 1000, 2000, 4000, 8000, 10000];

export function randomPeerToken() {
    const a = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    const b = new Uint8Array(24);
    globalThis.crypto.getRandomValues(b);
    return Array.from(b, (x) => a[x % a.length]).join("");
}

export class WorldRoom {
    /**
     * @param {object} o  url (wss://…/rt), ticket, room, game ("ofm-world"), token (this peer's,
     *                    stable across reloads), name, color, rate (states a second), WebSocketImpl
     */
    constructor(o) {
        this.o = { game: "ofm-world", rate: 5, ...o };
        this.WS = o.WebSocketImpl ?? globalThis.WebSocket;
        this.handlers = new Map();
        this.seq = 0;
        this.you = 0;
        this.peers = new Map();
        this.claims = new Map();
        this.pending = new Map(); // res → resolve
        this.queue = [];          // sent while disconnected
        this.offset = 0;
        this.bestRtt = Infinity;
        this.connected = false;
        this.closed = false;
        this.tries = 0;
        this.lastState = null;
        this.stateTimer = null;
        this.interest = undefined;
    }

    on(name, fn) {
        if (!this.handlers.has(name)) this.handlers.set(name, new Set());
        this.handlers.get(name).add(fn);
        return () => this.handlers.get(name)?.delete(fn);
    }

    emit(name, ...args) {
        for (const fn of this.handlers.get(name) ?? []) {
            try { fn(...args); } catch (err) { console.error("lil-room", name, err); }
        }
    }

    url() {
        const u = new URL(this.o.url);
        if (this.o.ticket) u.searchParams.set("ticket", this.o.ticket);
        return u.toString();
    }

    /** Resolves with the first welcome; rejects (err.code) if the first attempt is refused. */
    connect() {
        return new Promise((resolve, reject) => {
            this.firstWelcome = { resolve, reject };
            this._open();
        });
    }

    _open() {
        if (this.closed) return;
        let ws;
        try {
            ws = new this.WS(this.url());
        } catch (err) {
            return this._failed(Object.assign(new Error(String(err?.message ?? err)), { code: "net" }));
        }
        this.ws = ws;
        ws.onopen = () => {
            this._raw({
                t: "hello", v: 1, game: this.o.game, room: this.o.room, token: this.o.token,
                name: String(this.o.name ?? "table").slice(0, 24), color: this.o.color ?? "#2a5d84",
                ...(this.seq ? { have: this.seq } : {})
            });
        };
        ws.onmessage = (m) => {
            let msg;
            try { msg = JSON.parse(typeof m.data === "string" ? m.data : String(m.data)); } catch (_) { return; }
            this._message(msg);
        };
        ws.onclose = () => this._dropped();
        ws.onerror = () => { /* onclose follows */ };
    }

    _failed(err) {
        if (this.firstWelcome) {
            this.firstWelcome.reject(err);
            this.firstWelcome = null;
            this.closed = true;
            return;
        }
        this._dropped();
    }

    _dropped() {
        const was = this.connected;
        this.connected = false;
        clearInterval(this.pinger);
        if (this.closed) return;
        if (this.firstWelcome && !was && this.tries >= 2) {
            this.firstWelcome.reject(Object.assign(new Error("The server could not be reached."), { code: "net" }));
            this.firstWelcome = null;
            this.closed = true;
            return;
        }
        if (was) this.emit("lost");
        const wait = BACKOFF[Math.min(this.tries, BACKOFF.length - 1)];
        this.tries++;
        setTimeout(() => this._open(), wait);
    }

    _raw(msg) {
        if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
    }

    _sendOrQueue(msg) {
        if (this.connected) this._raw(msg);
        else this.queue.push(msg);
    }

    _message(m) {
        switch (m.t) {
            case "welcome": {
                const back = this.you !== 0;
                this.connected = true;
                this.tries = 0;
                this.you = m.you;
                this.room = m.room;
                this.meta = m.meta;
                this.peers = new Map((m.peers ?? []).map((p) => [p.id, p]));
                this.claims = new Map(Object.entries(m.claims ?? {}).map(([k, v]) => [k, v]));
                this._ping();
                this.pinger = setInterval(() => this._ping(), 3000);
                if (this.interest !== undefined) this._raw(this.interest ? { t: "sub", ...this.interest } : { t: "sub" });
                if (this.lastState) this._raw({ t: "state", s: this.lastState });
                for (const q of this.queue.splice(0)) this._raw(q);
                if (Number(m.first) > this.seq + 1 && this.seq > 0) this.emit("gap", { first: m.first, have: this.seq });
                this.emit(back ? "back" : "welcome", m);
                for (const e of m.events ?? []) this._event(e);
                for (const p of m.peers ?? []) if (p.id !== this.you && p.s) this.emit("state", p.id, p.s, m.now);
                if (this.firstWelcome) { this.firstWelcome.resolve(m); this.firstWelcome = null; }
                break;
            }
            case "ev":
                this._event(m);
                break;
            case "state":
                if (this.peers.has(m.id)) this.peers.get(m.id).s = m.s;
                this.emit("state", m.id, m.s, m.ts);
                break;
            case "presence": {
                const p = { ...(this.peers.get(m.id) ?? {}), ...m };
                this.peers.set(m.id, p);
                this.emit("presence", p);
                break;
            }
            case "claimed": {
                const r = this.pending.get(m.res);
                if (r) { this.pending.delete(m.res); r({ ok: m.owner === this.you, owner: m.owner }); }
                break;
            }
            case "pong": {
                const now = Date.now(), rtt = now - m.c;
                if (rtt <= this.bestRtt * 1.5 || !Number.isFinite(this.bestRtt)) {
                    this.bestRtt = Math.min(this.bestRtt, rtt);
                    this.offset = m.s + rtt / 2 - now;
                }
                break;
            }
            case "err": {
                const err = Object.assign(new Error(m.msg ?? m.code), { code: m.code, re: m.re, res: m.res });
                if (m.res && this.pending.has(m.res)) { this.pending.get(m.res)({ ok: false, owner: 0, error: err }); this.pending.delete(m.res); }
                if (this.firstWelcome && (m.re === "hello" || ["no-room", "forbidden", "full", "kicked", "version"].includes(m.code))) {
                    this.closed = true;
                    this.firstWelcome.reject(err);
                    this.firstWelcome = null;
                    try { this.ws.close(); } catch (_) { /* gone */ }
                    return;
                }
                this.emit("error", err);
                if (m.code === "ended" || m.code === "kicked") { this.closed = true; this.emit("ended", err); }
                break;
            }
        }
    }

    _event(e) {
        if (!Number.isFinite(e.seq) || e.seq <= this.seq) return; // already had it
        this.seq = e.seq;
        if (e.type === "claim") {
            this.claims.set(e.data?.res, e.from);
            const r = this.pending.get(e.data?.res);
            if (r && e.from === this.you) { this.pending.delete(e.data.res); r({ ok: true, owner: e.from }); }
        } else if (e.type === "release") {
            this.claims.delete(e.data?.res);
        } else if (e.type === "leave") {
            const p = this.peers.get(e.from);
            if (p) { p.on = false; p.gone = true; this.emit("presence", p); }
        } else if (e.type === "join") {
            this.peers.set(e.from, { ...(this.peers.get(e.from) ?? {}), id: e.from, name: e.data?.name, color: e.data?.color, on: true });
        }
        this.emit("event", e);
    }

    _ping() {
        this._raw({ t: "ping", c: Date.now() });
    }

    /** The server's clock (ms). */
    now() {
        return Date.now() + this.offset;
    }

    /** This peer's state (throttled to `rate` a second; the latest wins). */
    publish(s) {
        this.lastState = s;
        if (this.stateTimer) return;
        const send = () => {
            this.stateTimer = null;
            if (this.connected && this.lastState) this._raw({ t: "state", s: this.lastState });
        };
        this.stateTimer = setTimeout(send, 1000 / this.o.rate);
    }

    /** Receive only states within r of (x, y); null: all. */
    subscribe(circle) {
        this.interest = circle;
        if (this.connected) this._raw(circle ? { t: "sub", ...circle } : { t: "sub" });
    }

    send(type, data) {
        this._sendOrQueue({ t: "ev", type, data });
    }

    claim(res, data) {
        return new Promise((resolve) => {
            if (this.claims.get(res) === this.you && this.you) return resolve({ ok: true, owner: this.you });
            this.pending.set(res, resolve);
            this._sendOrQueue({ t: "claim", res, ...(data ? { data } : {}) });
        });
    }

    release(res) {
        this._sendOrQueue({ t: "release", res });
    }

    /** For tests: drop the connection as a network cut would (it comes back by itself). */
    drop() {
        try { this.ws?.close(); } catch (_) { /* gone */ }
    }

    close() {
        this.closed = true;
        clearInterval(this.pinger);
        try { this._raw({ t: "leave" }); this.ws?.close(); } catch (_) { /* gone */ }
    }
}
