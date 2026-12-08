import { createHash } from 'node:crypto';

/**
 * Hash the card content, excluding account-local favorite and AIBAR import
 * provenance metadata so identical copies remain deduplicated in browse views.
 * @param {object} character Character card
 * @returns {string|undefined} Content identity for valid card data
 */
export function characterContentHash(character) {
    const data = character.data;
    if (!data || typeof data !== 'object' || !data.name) return undefined;
    const extensions = { ...data.extensions };
    delete extensions.fav;
    delete extensions.aibar;
    const content = { spec: character.spec, spec_version: character.spec_version, data: { ...data, extensions } };
    const canonical = JSON.stringify(content, (_key, value) => {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
        }
        return value;
    });
    return createHash('sha256').update(canonical).digest('hex');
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
