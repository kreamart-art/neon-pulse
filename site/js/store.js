// localStorage / sessionStorage that never throws (private mode, full disk).
const wrap = (getStore) => ({
    get(k) { try { return getStore().getItem(k); } catch { return null; } },
    set(k, v) { try { getStore().setItem(k, String(v)); } catch { /* ignore */ } },
    del(k) { try { getStore().removeItem(k); } catch { /* ignore */ } },
});

export const store = wrap(() => window.localStorage);
export const session = wrap(() => window.sessionStorage);
