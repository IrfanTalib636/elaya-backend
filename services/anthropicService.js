const ApiError = require('../utils/ApiError');

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const RETIRED_MODELS = new Set([
    'claude-sonnet-4-5',
    'claude-sonnet-4-5-20250929',
    'claude-sonnet-4-20250514',
    'claude-sonnet-4',
    'claude-sonnet-4-0',
]);

const isAiEnabled = () => {
    if (process.env.AI_ENABLED === 'false') return false;
    return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
};

const getModel = () => {
    const configured = String(process.env.ANTHROPIC_MODEL || DEFAULT_MODEL).trim();
    if (!configured || RETIRED_MODELS.has(configured)) return DEFAULT_MODEL;
    return configured;
};

/**
 * Strip markdown fences and parse model JSON output.
 */
const parseJsonFromModelText = (text) => {
    if (!text || typeof text !== 'string') {
        throw new ApiError(502, 'Empty AI response');
    }
    const cleaned = text.replace(/```json|```/gi, '').trim();
    try {
        return JSON.parse(cleaned);
    } catch {
        const start = cleaned.indexOf('{');
        const end = cleaned.lastIndexOf('}');
        if (start >= 0 && end > start) {
            return JSON.parse(cleaned.slice(start, end + 1));
        }
        throw new ApiError(502, 'AI response was not valid JSON');
    }
};

const extractTextFromContent = (content = []) =>
    (Array.isArray(content) ? content : [])
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim();

/**
 * Call Claude Messages API (server-side only).
 * Sonnet 5.5: no sampling params, no assistant prefill, no thinking.disabled.
 * between_tools keeps the previous no-up-front-thinking behaviour.
 *
 * @param {{ system: string, messages: object[], maxTokens?: number, expectJson?: boolean }} opts
 * @returns {Promise<{ text: string, raw: object, parsed: object|null }>}
 */
const callClaude = async ({ system, messages, maxTokens = 4096, expectJson = true }) => {
    if (!isAiEnabled()) {
        const err = new ApiError(
            503,
            'AI is not configured — set ANTHROPIC_API_KEY (and AI_ENABLED=true) on the server'
        );
        err.code = 'AI_DISABLED';
        throw err;
    }

    const apiKey = process.env.ANTHROPIC_API_KEY.trim();

    let response;
    try {
        response = await fetch(ANTHROPIC_API_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': apiKey,
                'anthropic-version': ANTHROPIC_VERSION,
            },
            body: JSON.stringify({
                model: getModel(),
                max_tokens: maxTokens,
                system,
                messages,
                thinking: { type: 'between_tools' },
                output_config: { effort: 'medium' },
            }),
        });
    } catch (networkErr) {
        const cause = networkErr?.cause;
        const detail =
            cause?.code === 'ENOTFOUND'
                ? `DNS lookup failed for api.anthropic.com (${cause.code}). Check network / restart the backend outside a restricted sandbox.`
                : networkErr?.message || 'Network error calling Anthropic';
        const err = new ApiError(502, detail);
        err.code = 'AI_NETWORK';
        throw err;
    }

    const raw = await response.json().catch(() => ({}));

    if (!response.ok) {
        const msg =
            raw?.error?.message ||
            raw?.message ||
            `Anthropic API error HTTP ${response.status}`;
        const err = new ApiError(502, msg);
        err.code = 'AI_UPSTREAM';
        throw err;
    }

    if (raw.stop_reason === 'refusal') {
        const err = new ApiError(502, 'AI refused to complete this request');
        err.code = 'AI_REFUSAL';
        throw err;
    }

    const text = extractTextFromContent(raw.content);

    if (!text) {
        const err = new ApiError(
            502,
            raw.stop_reason === 'max_tokens'
                ? 'AI response hit the token limit before returning text'
                : 'Empty AI response'
        );
        err.code = 'AI_UPSTREAM';
        throw err;
    }

    let parsed = null;
    if (expectJson) {
        parsed = parseJsonFromModelText(text);
    }

    return { text, raw, parsed };
};

/**
 * Build an image content block from buffer + mime.
 */
const imageContentFromBuffer = (buffer, mimeType = 'image/jpeg') => ({
    type: 'image',
    source: {
        type: 'base64',
        media_type: mimeType,
        data: Buffer.from(buffer).toString('base64'),
    },
});

module.exports = {
    isAiEnabled,
    getModel,
    callClaude,
    parseJsonFromModelText,
    imageContentFromBuffer,
};
