'use strict';
/**
 * Live readings that do not jump (2026-12-05, the owner: "the battery can report retarded numbers … someone will hit
 * the motor and then suddenly it voltage spikes and it's like 20% battery … it should be smarter … a modular system
 * people can use … latency, same thing").
 *
 * One small, dependency-free filter for any number a device reports over time:
 *   - a Hampel filter: a reading far from the median of the recent ones (more than k scaled MADs, and more than a floor)
 *     is a spike and is replaced by that median, so a motor's voltage sag or a lost packet never shows;
 *   - then an exponential moving average, for a value that glides instead of stepping;
 *   - optionally a rounding step, and a rate limit (a battery falls slowly: at most `maxDropPerMin`).
 * Latency uses the rolling median (spikes are normal for a network; the median is what a person feels) and reports p95.
 *
 *   const s = createSmoother({ window: 9, k: 3, floor: 0.04, alpha: 0.25 });
 *   s.push(value, atMs) → the smoothed value (or null with no readings);  s.value, s.reset()
 *   const l = createLatency({ window: 15 });  l.push(ms) → { median, p95 }
 */

const median = (xs) => {
    const a = [...xs].sort((x, y) => x - y);
    const m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

function createSmoother({ window = 9, k = 3, floor = 0, alpha = 0.25, step = 0, maxDropPerMin = Infinity, maxRisePerMin = Infinity } = {}) {
    let recent = [];
    let value = null;
    let at = null;
    return {
        get value() { return value; },
        reset() { recent = []; value = null; at = null; },
        push(raw, now = Date.now()) {
            const v = Number(raw);
            if (!Number.isFinite(v)) return value;
            recent.push(v);
            if (recent.length > window) recent.shift();
            let x = v;
            if (recent.length >= 3) {
                const med = median(recent);
                const mad = 1.4826 * median(recent.map((r) => Math.abs(r - med)));
                if (Math.abs(v - med) > Math.max(k * mad, floor)) x = med;   // a spike: the recent median stands for it
            }
            let next = value == null ? x : value + alpha * (x - value);
            if (value != null && at != null) {
                const mins = Math.max(0, now - at) / 60000;
                next = Math.max(value - maxDropPerMin * mins, Math.min(value + maxRisePerMin * mins, next));
            }
            value = next;
            at = now;
            return step ? Math.round(value / step) * step : value;
        },
    };
}

function createLatency({ window = 15 } = {}) {
    let recent = [];
    return {
        reset() { recent = []; },
        push(ms) {
            const v = Number(ms);
            if (Number.isFinite(v) && v >= 0) { recent.push(v); if (recent.length > window) recent.shift(); }
            if (!recent.length) return { median: null, p95: null };
            const a = [...recent].sort((x, y) => x - y);
            return { median: Math.round(median(a)), p95: Math.round(a[Math.min(a.length - 1, Math.ceil(a.length * 0.95) - 1)]) };
        },
    };
}

/** The battery's filter: spikes over 4 points are ignored, the level glides, and it falls at most 3 points a minute. */
const batterySmoother = () => createSmoother({ window: 9, k: 3, floor: 0.04, alpha: 0.2, maxDropPerMin: 0.03, maxRisePerMin: 0.2 });

module.exports = { createSmoother, createLatency, batterySmoother, median };
