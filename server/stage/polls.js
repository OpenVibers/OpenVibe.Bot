'use strict';
// A poll on the stage (stage 5, the owner 12-03: "way more over-engineered … super customizable"): a question viewers vote
// on over the video. One vote a person (a guest: their socket), changeable until the owner closes it; counted live for
// everyone who sees it, or kept back until it closes (results: 'after'); kept between viewers and restarts
// (stage_element_state, written at most every 2 s), at most MAX_VOTERS voters a poll.

const MAX_VOTERS = 2000;
const SAVE_MS = 2000;
const SEND_MS = 250;
const VOTE_GAP_MS = 400;

function createStagePolls({ store, hub, elementsOf, canSee, now = () => Date.now(), log = console }) {
    const loads = new Map();   // element id → Promise<{ votes: Map(voter → choice), closed }>
    const saveTimers = new Map();
    const sendTimers = new Map();
    const lastVote = new Map();   // voter → when they last voted (taps on two buttons at once are one vote)

    function load(id) {
        if (!loads.has(id)) {
            loads.set(id, (async () => {
                const saved = await store.state(id).catch(() => null);
                const s = { votes: new Map(), closed: false };
                if (saved && saved.votes && typeof saved.votes === 'object') {
                    for (const [k, v] of Object.entries(saved.votes)) if (Number.isInteger(v) && v >= 0) s.votes.set(k, v);
                }
                s.closed = !!(saved && saved.closed);
                return s;
            })());
        }
        return loads.get(id);
    }
    function countsOf(el, s) {
        const c = new Array((el.props.choices || []).length).fill(0);
        for (const v of s.votes.values()) if (v < c.length) c[v] += 1;
        return c;
    }
    const tools = (viewer) => !!viewer && ['owner', 'mod'].includes(viewer.role);
    function canVote(el, viewer, s) {
        if (!viewer || !viewer.playerId || s.closed || viewer.timedOut) return false;
        return el.props.who !== 'signed_in' || viewer.signedIn;
    }

    /** What one viewer sees of a poll: the counts (unless kept back), how many voted, their own pick, if they may vote. */
    async function frame(el, viewer) {
        const s = await load(el.id);
        const counts = countsOf(el, s);
        const total = counts.reduce((a, b) => a + b, 0);
        const own = viewer && viewer.playerId && s.votes.has(viewer.playerId) ? s.votes.get(viewer.playerId) : null;
        const show = el.props.results !== 'after' || s.closed || tools(viewer);
        return {
            counts: show ? counts : null, total, closed: s.closed, mine: own !== null && own < counts.length ? own : null,
            can_vote: canVote(el, viewer, s), ...(el.props.who === 'signed_in' && viewer && !viewer.signedIn ? { why: 'Sign in to vote.' } : {}),
        };
    }

    async function pollOf(viewer, msg) {
        const id = String(msg.element || '');
        const list = await elementsOf(viewer.robotId);
        const el = list.find((e) => e.id === id);
        if (!el || el.kind !== 'poll' || !canSee(el, viewer)) return null;
        return el;
    }

    /** stage_vote { element, choice }: a viewer picks (or changes) their answer. */
    async function vote(viewer, msg) {
        const el = await pollOf(viewer, msg);
        if (!el) return { ok: false, error: 'That poll is not on this stage.' };
        const s = await load(el.id);
        if (s.closed) return { ok: false, error: 'The poll is closed.' };
        if (!viewer.playerId) return { ok: false, error: 'Sign in to vote.' };
        if (el.props.who === 'signed_in' && !viewer.signedIn) return { ok: false, error: 'Sign in to vote: the owner keeps this poll for signed-in people.' };
        if (viewer.timedOut) return { ok: false, error: 'You are timed out here.' };
        const choice = Number(msg.choice);
        if (!Number.isInteger(choice) || choice < 0 || choice >= el.props.choices.length) return { ok: false, error: 'Pick one of the answers.' };
        const t = now();
        if (t - (lastVote.get(viewer.playerId) || 0) < VOTE_GAP_MS) return { ok: false, error: 'slow', quiet: true };
        if (!s.votes.has(viewer.playerId) && s.votes.size >= MAX_VOTERS) return { ok: false, error: 'The poll is full.' };
        lastVote.set(viewer.playerId, t);
        if (lastVote.size > 10000) lastVote.delete(lastVote.keys().next().value);
        if (s.votes.get(viewer.playerId) === choice) return { ok: true };
        s.votes.set(viewer.playerId, choice);
        changed(viewer.robotId, el);
        return { ok: true };
    }

    /** stage_poll { element, action: close | open | reset }: the owner's and Mods' tools. */
    async function tool(viewer, msg) {
        if (!tools(viewer)) return { ok: false, error: 'Only the owner and Mods close or reset a poll.' };
        const el = await pollOf(viewer, msg);
        if (!el) return { ok: false, error: 'That poll is not on this stage.' };
        const s = await load(el.id);
        const action = String(msg.action || '');
        if (action === 'close') s.closed = true;
        else if (action === 'open') s.closed = false;
        else if (action === 'reset') { s.votes.clear(); s.closed = false; }
        else return { ok: false, error: 'close, open or reset' };
        changed(viewer.robotId, el);
        return { ok: true };
    }

    function changed(robotId, el) {
        if (!saveTimers.has(el.id)) {
            const t = setTimeout(() => { saveTimers.delete(el.id); save(el.id); }, SAVE_MS);
            if (t.unref) t.unref();
            saveTimers.set(el.id, t);
        }
        if (!sendTimers.has(el.id)) {
            const t = setTimeout(() => { sendTimers.delete(el.id); send(robotId, el.id).catch((e) => log.warn(`[Bot] stage poll: ${e.message}`)); }, SEND_MS);
            if (t.unref) t.unref();
            sendTimers.set(el.id, t);
        }
    }
    async function save(id) {
        const p = loads.get(id);
        if (!p) return;
        const s = await p;
        await store.putState(id, { votes: Object.fromEntries(s.votes), closed: s.closed }).catch((e) => log.warn(`[Bot] stage poll save: ${e.message}`));
    }
    /** Everyone who sees the poll gets its count (each their own: their pick, whether they may vote). */
    async function send(robotId, id) {
        const el = (await elementsOf(robotId)).find((e) => e.id === id);
        if (!el) return;
        for (const conn of hub.subscribers(robotId)) {
            const viewer = hub.viewerOf(conn);
            if (viewer && canSee(el, viewer)) hub.send(conn, 'stage_poll', { element: id, ...(await frame(el, viewer)) });
        }
    }

    /** Elements were saved or removed: a removed poll is forgotten (its row went with it), a changed one sent again. */
    function forget(keep) {
        for (const id of [...loads.keys()]) if (!keep.has(id)) { loads.delete(id); clearTimeout(saveTimers.get(id)); saveTimers.delete(id); }
    }
    async function close() {
        for (const [id, t] of saveTimers) { clearTimeout(t); await save(id); }
        saveTimers.clear();
        for (const t of sendTimers.values()) clearTimeout(t);
        sendTimers.clear();
    }

    return { frame, vote, tool, forget, close, _loads: loads };
}

module.exports = { createStagePolls, MAX_VOTERS };
