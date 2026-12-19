export function fmtMs(ms) {
    if (ms < 1000)
        return `${Math.round(ms)} ms`;
    if (ms < 60_000)
        return `${(ms / 1000).toFixed(1)} s`;
    return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}
export function fmtBytes(b) {
    const abs = Math.abs(b);
    const sign = b < 0 ? '-' : '';
    if (abs < 1024)
        return `${sign}${abs} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = abs / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${sign}${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}
export const fmtNum = (n) => n.toLocaleString('en-US');
/** "512MB", "2 GB", "1048576" → bytes. */
export function parseBytes(s) {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?\s*$/i.exec(s);
    if (!m)
        throw new Error(`"${s}" is not a size like 500MB or 2GB`);
    const mult = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 }[(m[2] ?? 'b').toLowerCase()];
    return Math.round(Number(m[1]) * mult);
}
