'use strict';
/**
 * A machine's own models (AI on your own machines, contracts 0.219.0 kind ai), from the capabilities its OpenVibe Link
 * declares. The Link reports each plugin's describe under the plugin's name, so the ai plugin (Link v0.27.0) arrives as
 * capabilities.ai = { ai: { models, ready, max_tokens } }; a computer plugin that offered ai itself would put it in
 * capabilities.computer.ai. → { models, ready, max_tokens } or null
 */
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function aiOf(capabilities) {
    if (!isObj(capabilities)) return null;
    if (isObj(capabilities.ai) && isObj(capabilities.ai.ai)) return capabilities.ai.ai;
    if (isObj(capabilities.computer) && isObj(capabilities.computer.ai)) return capabilities.computer.ai;
    return null;
}

/**
 * Whether a machine's models are offered to the network (OpenVibe Link ai plugin 0.3.0): the owner turned on "Offer to
 * the network" and the offer names its models. The one rule for both the gate (api/v1.js communityAi) and what the
 * machines page says about sharing (machine-ai-uses.js).
 */
function offersToNetwork(ai) {
    const offer = isObj(ai) ? ai.offer : null;
    return Boolean(isObj(offer) && offer.enabled === true && Array.isArray(offer.models) && offer.models.length);
}

/**
 * A machine's declared capabilities as they may leave Bot outside its machine view: without the ai plugin's raw `uses`
 * (plan card 15 AW-03). Its unchecked sentences may say where prompts go; they leave only as machineOut's checked
 * computer.ai_uses (machine-ai-uses.js). Everything else stays as declared.
 */
function withoutUses(capabilities) {
    if (!isObj(capabilities)) return capabilities;
    const strip = (ai) => (isObj(ai) && 'uses' in ai ? (({ uses, ...rest }) => rest)(ai) : ai);
    let out = capabilities;
    if (isObj(out.ai) && isObj(out.ai.ai) && 'uses' in out.ai.ai) out = { ...out, ai: { ...out.ai, ai: strip(out.ai.ai) } };
    if (isObj(out.computer) && isObj(out.computer.ai) && 'uses' in out.computer.ai) out = { ...out, computer: { ...out.computer, ai: strip(out.computer.ai) } };
    return out;
}

/** The computer kinds a machine offers: its computer plugin's capabilities, with its models from the ai plugin. */
function computerCaps(capabilities) {
    const c = isObj(capabilities) && isObj(capabilities.computer) ? capabilities.computer : null;
    const ai = aiOf(capabilities);
    if (!c) return ai ? { ai } : null;
    return ai && !isObj(c.ai) ? { ...c, ai } : c;
}

// A read-aloud voice is a private capability, never part of a community offer.
function offersSpeech(ai, value) {
    return !!ai && ai.speech === true && typeof value.model === 'string' && !value.model.startsWith('community/')
        && Array.isArray(ai.models) && ai.models.includes(value.model)
        && typeof value.voice === 'string' && Array.isArray(ai.voices) && ai.voices.includes(value.voice);
}

module.exports = { offersSpeech, aiOf, computerCaps, offersToNetwork, withoutUses };
