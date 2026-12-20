// Must serialize identically in the browser and server. The Anima status
// renderer appends its floor-specific display macro to the active swipe.
export function effectInput(messages, integrity, legacy = false) {
    const last = messages.at(-1);
    const suffix = `\n\n{{ANIMA_STATUS::${messages.length - 1}}}`;
    const clean = s => typeof s === 'string' && s.endsWith(suffix) ? s.slice(0, -suffix.length) : s;
    return [integrity, last.extra?.background_id, messages.map(m => {
        const active = m === last;
        // Other candidates are not input to this operation. The selected
        // body is authoritative even during render before swipe_info sync.
        if (!legacy && active) return [m.name, m.is_user, m.send_date, clean(m.mes), m.swipe_id ?? 0, [clean(m.mes)]];
        if (!legacy && !m.is_user && !m.extra?.isSmallSys && !m.swipes) return [m.name, m.is_user, m.send_date, m.mes, 0, [m.mes ?? '']];
        const swipes = active && Array.isArray(m.swipes) ? m.swipes.map((s, i) => i === (m.swipe_id ?? 0) ? clean(s) : s) : m.swipes;
        // A non-streaming render precedes saveReply's initialization of
        // swipe 0. Treat that initialization as the same ordinary input.
        if (active && !last.extra?.background_id && m.swipe_id == null && !swipes) {
            return [m.name, m.is_user, m.send_date, clean(m.mes), 0, [clean(m.mes)]];
        }
        return [m.name, m.is_user, m.send_date, active ? clean(m.mes) : m.mes, m.swipe_id, swipes];
    })];
}
