const ApiError = require('../utils/ApiError');
const { ELAYA_TATTOO_PHOTO_VALIDATION_SYSTEM } = require('../content/aiPrompts');
const {
    callClaude,
    imageContentFromBuffer,
    isAiEnabled,
} = require('./anthropicService');

/** Slots where the photo must document tattoo / PMU on skin. */
const VALIDATED_SLOTS = new Set(['main', 'detail', 'marker', 'zone']);

const DEFAULT_REJECT_MESSAGE =
    'This photo does not appear to show a tattoo or permanent makeup. Please upload a clear photo of the area to be treated.';

/**
 * @param {string} slot
 * @returns {boolean}
 */
const shouldValidateTattooPhoto = (slot) => VALIDATED_SLOTS.has(String(slot || '').trim());

/**
 * Vision check: reject obviously irrelevant intake/zone photos.
 * Fail-open when AI is disabled or the upstream call fails (do not block uploads).
 *
 * @param {{ buffer: Buffer, mimeType: string, slot: string }} opts
 * @returns {Promise<{ checked: boolean, skipped?: string, result?: object }>}
 */
const assertRelevantTattooPhoto = async ({ buffer, mimeType, slot }) => {
    if (!shouldValidateTattooPhoto(slot)) {
        return { checked: false, skipped: 'slot' };
    }

    if (!isAiEnabled()) {
        return { checked: false, skipped: 'ai_disabled' };
    }

    let parsed;
    try {
        const response = await callClaude({
            system: ELAYA_TATTOO_PHOTO_VALIDATION_SYSTEM,
            maxTokens: 1024,
            messages: [
                {
                    role: 'user',
                    content: [
                        imageContentFromBuffer(buffer, mimeType || 'image/jpeg'),
                        {
                            type: 'text',
                            text: `Slot: ${slot}. Is this a suitable tattoo/PMU documentation photo? Reply with JSON only.`,
                        },
                    ],
                },
            ],
        });
        parsed = response.parsed;
    } catch (err) {
        console.warn(
            '[tattooPhotoValidation] AI check skipped:',
            err?.code || err?.message || err
        );
        return { checked: false, skipped: 'ai_error' };
    }

    const isRelevant = parsed?.is_relevant_photo !== false;
    const confidence = parsed?.confidence || 'low';
    const label = parsed?.label || 'unclear';

    // Only hard-reject high-confidence mismatches so faded/partial tattoos are not blocked.
    if (!isRelevant && confidence === 'high') {
        const reason =
            typeof parsed?.reason === 'string' && parsed.reason.trim()
                ? parsed.reason.trim()
                : DEFAULT_REJECT_MESSAGE;
        const error = new ApiError(400, reason, null, 'NOT_A_TATTOO_PHOTO');
        error.errors = [
            {
                field: 'file',
                message: reason,
                label,
                confidence,
            },
        ];
        throw error;
    }

    return {
        checked: true,
        result: {
            is_relevant_photo: Boolean(isRelevant),
            confidence,
            label,
            reason: parsed?.reason || null,
        },
    };
};

module.exports = {
    VALIDATED_SLOTS,
    shouldValidateTattooPhoto,
    assertRelevantTattooPhoto,
    DEFAULT_REJECT_MESSAGE,
};
