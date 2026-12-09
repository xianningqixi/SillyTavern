import { createHash } from 'node:crypto';

/**
 * Hash the card content, excluding account-local favorite and AIBAR import
 * provenance metadata so identical copies remain deduplicated in browse views.
 * @param {object} character Character card
 * @returns {string|undefined} Content identity for valid card data
 */
function writeCanonicalToHasher(hasher) {
    let chunk = '';
    const flush = () => {
        if (chunk) {
            hasher.update(chunk);
            chunk = '';
        }
    };
    const append = (str) => {
        chunk += str;
        if (chunk.length >= 65536) {
            hasher.update(chunk);
            chunk = '';
        }
    };
    const visit = (val) => {
        if (val === null) {
            append('null');
            return;
        }
        const t = typeof val;
        if (t === 'string') {
            append(JSON.stringify(val));
            return;
        }
        if (t === 'number') {
            append(Number.isFinite(val) ? String(val) : 'null');
            return;
        }
        if (t === 'boolean') {
            append(val ? 'true' : 'false');
            return;
        }
        if (t !== 'object') {
            append('null');
            return;
        }
        if (typeof val.toJSON === 'function') {
            visit(val.toJSON());
            return;
        }
        if (Array.isArray(val)) {
            append('[');
            for (let i = 0; i < val.length; i++) {
                if (i > 0) append(',');
                const elem = val[i];
                const et = typeof elem;
                if (elem === undefined || et === 'function' || et === 'symbol') {
                    append('null');
                } else {
                    visit(elem);
                }
            }
            append(']');
            return;
        }
        append('{');
        const keys = Object.keys(val).sort();
        let wroteAny = false;
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const prop = val[k];
            const pt = typeof prop;
            if (prop === undefined || pt === 'function' || pt === 'symbol') continue;
            if (wroteAny) append(',');
            wroteAny = true;
            append(JSON.stringify(k));
            append(':');
            visit(prop);
        }
        append('}');
    };
    return { visit, flush };
}

export function characterContentHash(character) {
    const data = character.data;
    if (!data || typeof data !== 'object' || !data.name) return undefined;
    const extensions = { ...data.extensions };
    delete extensions.fav;
    delete extensions.aibar;
    const content = { spec: character.spec, spec_version: character.spec_version, data: { ...data, extensions } };
    const hasher = createHash('sha256');
    const writer = writeCanonicalToHasher(hasher);
    writer.visit(content);
    writer.flush();
    return hasher.digest('hex');
}

/**
 * List-only projection. Runtime data must be loaded with /characters/get.
 * @param {object} character Character card
 * @returns {object} AIBAR list summary
 */
export function toAibarCharacterSummary(character) {
    const description = character.description || character.data?.description || '';
    const creatorNotes = character.data?.creator_notes || character.creatorcomment || '';
    const scenario = character.scenario || character.data?.scenario || '';
    const firstMes = character.first_mes || character.data?.first_mes || '';
    return {
        shallow: true,
        content_hash: characterContentHash(character),
        name: character.name,
        avatar: character.avatar,
        fav: character.fav,
        description: String(description).slice(0, 600),
        creator_notes: String(creatorNotes).slice(0, 400),
        scenario: String(scenario).slice(0, 400),
        first_mes_preview: String(firstMes).slice(0, 300),
        tags: character.tags || character.data?.tags || [],
        date_added: character.date_added,
        create_date: character.create_date,
        date_last_chat: character.date_last_chat,
        chat_size: character.chat_size,
        data_size: character.data_size,
    };
}
