// Turn-based shared worlds: the turn's state, rebuilt from the room's ordered events. Pure (and
// unit-tested). Every table folds the same events in the same order, so every table resolves a
// turn the same way: nobody is the referee.
//
//   turn-open   {n, deadline, tb}        the table that won the claim `turn:<n>` opens turn n
//   turn-submit {n, tb, moves, changes}  a table's orders for turn n (the last one counts)
//   turn-close  {n, tb}                  the table that won the claim `close:<n>` closes it
//
// A turn opens only after the previous one closed; submits for a turn that is not open, and
// events for other numbers, are ignored (a late submit does not roll into the next turn).

export function initialTurns() {
    return { last: 0, open: null, resolved: [] };
}

/** Fold one ordered event ({seq, ts, type, data}); returns the new state (the old is untouched). */
export function foldTurn(st, ev) {
    const d = ev?.data ?? {};
    const n = Number(d.n);
    switch (ev?.type) {
        case "turn-open":
            if (st.open || n !== st.last + 1) return st;
            return { ...st, open: { n, deadline: Number(d.deadline) || null, openedBy: d.tb ?? null, openedAt: ev.seq, submits: {} } };
        case "turn-submit": {
            if (!st.open || n !== st.open.n || !d.tb) return st;
            const submits = { ...st.open.submits, [d.tb]: { seq: ev.seq, moves: d.moves ?? [], changes: d.changes ?? [] } };
            return { ...st, open: { ...st.open, submits } };
        }
        case "turn-close": {
            if (!st.open || n !== st.open.n) return st;
            const order = Object.entries(st.open.submits).sort((a, b) => a[1].seq - b[1].seq);
            const result = { n, closedAt: ev.seq, closedBy: d.tb ?? null, submits: Object.fromEntries(order), tables: order.map(([tb]) => tb) };
            return { last: n, open: null, resolved: [...st.resolved.slice(-9), result] };
        }
        default:
            return st;
    }
}

/** May a table close the open turn now: everyone present has submitted, or the deadline passed? */
export function canClose(st, presentTables, now) {
    if (!st.open) return false;
    const all = presentTables.length > 0 && presentTables.every((tb) => st.open.submits[tb]);
    const late = st.open.deadline != null && now >= st.open.deadline;
    return all || late;
}

/** The token positions a resolved turn leaves, per table: {tb: {tokenId: {x, y}}}. */
export function positionsAfter(result) {
    const out = {};
    for (const [tb, s] of Object.entries(result?.submits ?? {})) {
        out[tb] = {};
        for (const m of s.moves ?? []) {
            if (Array.isArray(m) && Number.isFinite(m[1]) && Number.isFinite(m[2])) out[tb][String(m[0])] = { x: m[1], y: m[2], name: m[3] ?? null };
        }
    }
    return out;
}
