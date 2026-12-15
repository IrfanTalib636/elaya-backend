const crypto = require('crypto');
const Customer = require('../models/customerModel');
const User = require('../models/userModel');
const Case = require('../models/caseModel');
const Appointment = require('../models/appointmentModel');
const ChatConversation = require('../models/chatConversationModel');
const ChatMessage = require('../models/chatMessageModel');
const ActivityEvent = require('../models/activityEventModel');
const Session = require('../models/sessionModel');
const Anamnesis = require('../models/anamnesisModel');
const NachsorgeCheck = require('../models/nachsorgeCheckModel');
const FileAccessAudit = require('../models/fileAccessAuditModel');
const ShopOrder = require('../models/shopOrderModel');
const StudioTransferRequest = require('../models/studioTransferRequestModel');
const RefreshToken = require('../models/refreshTokenModel');
const PasswordResetToken = require('../models/passwordResetTokenModel');
const { removeFile } = require('./fileStorageService');
const {
    isSignatureStoragePath,
} = require('../utils/signatureStorage');
const { getIO } = require('../sockets/io');
const { USER_STATUS, APPOINTMENT_STATUS } = require('../config/constants');

/**
 * Placeholder written over the customer name on records that survive account
 * closure. Stored strings cannot be translated at render time; studio UI is
 * German-first.
 */
const ANONYMIZED_NAME = 'Gelöschtes Konto';

const idString = (value) => (value ? value.toString() : null);

/**
 * Soft-delete / account closure for customers.
 *
 * For the customer (App Store / self-service delete):
 * - Login is permanently closed (gesperrt, credentials scrambled)
 * - They can no longer access the app
 * - Profile contact fields are anonymized
 * - Open future appointments are cancelled
 *
 * For Elaya / studio tracking (kept in DB):
 * - Customer shell + all cases, sessions, anamnesis, aftercare, photos
 * - Chat history, activity events, Elaycoin ledger
 * - Shop orders + transfer requests (PII stripped where needed)
 *
 * This is intentional soft-delete: "delete account" for the user, retain the
 * operational history for platform/studio follow-up and legal retention.
 */
const anonymizeRetainedRecords = async (customerId) => {
    const orders = await ShopOrder.updateMany(
        { customer: customerId },
        {
            $set: {
                'lieferadresse.vorname': ANONYMIZED_NAME,
                'lieferadresse.nachname': '',
                'lieferadresse.strasse': '',
                'lieferadresse.plz': '',
                'lieferadresse.ort': '',
            },
        }
    );

    const transferRequests = await StudioTransferRequest.find({ customer: customerId })
        .select('einwilligung_unterschrift')
        .lean();
    for (const request of transferRequests) {
        if (isSignatureStoragePath(request.einwilligung_unterschrift)) {
            await removeFile(request.einwilligung_unterschrift);
        }
    }
    const transfers = await StudioTransferRequest.updateMany(
        { customer: customerId },
        { $set: { kunde_name: ANONYMIZED_NAME, einwilligung_unterschrift: '' } }
    );

    return {
        shop_orders: orders.modifiedCount ?? 0,
        studio_transfer_requests: transfers.modifiedCount ?? 0,
    };
};

const disconnectUserSockets = (userId) => {
    const io = getIO();
    if (!io) return 0;
    const target = idString(userId);
    let dropped = 0;
    for (const socket of io.sockets.sockets.values()) {
        if (idString(socket.user?._id) === target) {
            socket.disconnect(true);
            dropped += 1;
        }
    }
    return dropped;
};

/**
 * @param {object} params
 * @param {import('mongoose').Types.ObjectId} params.customerId
 * @param {import('mongoose').Types.ObjectId} params.userId
 * @returns {Promise<object>} audit report
 */
const deleteCustomerAccount = async ({ customerId, userId }) => {
    const closed = {};
    const retained = {};
    const run = async (key, promise, bucket = closed) => {
        const result = await promise;
        bucket[key] = result.deletedCount ?? result.modifiedCount ?? result.matchedCount ?? 0;
    };

    // Cancel open appointments — customer will not attend after account closure.
    await run(
        'future_appointments_cancelled',
        Appointment.updateMany(
            {
                customer: customerId,
                status: {
                    $nin: [
                        APPOINTMENT_STATUS.STORNIERT,
                        APPOINTMENT_STATUS.CANCELLED,
                        APPOINTMENT_STATUS.COMPLETED,
                    ],
                },
            },
            { $set: { status: APPOINTMENT_STATUS.STORNIERT } }
        )
    );

    const anonymized = await anonymizeRetainedRecords(customerId);

    // Everything stays linked to the customer shell for studio/admin tracking.
    const caseIds = await Case.find({ customer: customerId }).distinct('_id');
    const [
        casesCount,
        appointmentsCount,
        sessionsCount,
        anamnesisCount,
        nachsorgeCount,
        chatMsgCount,
        chatConvCount,
        activityCount,
    ] = await Promise.all([
        Case.countDocuments({ customer: customerId }),
        Appointment.countDocuments({ customer: customerId }),
        Session.countDocuments({ customer: customerId }),
        caseIds.length
            ? Anamnesis.countDocuments({ case: { $in: caseIds } })
            : Promise.resolve(0),
        NachsorgeCheck.countDocuments({ customer: customerId }),
        ChatMessage.countDocuments({ customer: customerId }),
        ChatConversation.countDocuments({ customer: customerId }),
        ActivityEvent.countDocuments({ customer: customerId }),
    ]);

    retained.cases = casesCount;
    retained.appointments = appointmentsCount;
    retained.sessions = sessionsCount;
    retained.anamnesis = anamnesisCount;
    retained.nachsorge_checks = nachsorgeCount;
    retained.chat_messages = chatMsgCount;
    retained.chat_conversations = chatConvCount;
    retained.activity_events = activityCount;
    retained.medical_and_treatment_records = true;
    retained.photos_and_signatures = true;
    retained.tracking_history = true;

    // Only kill active sessions / reset tokens — not the historical record.
    await run('file_access_audits', FileAccessAudit.deleteMany({ user: userId }));
    await run('refresh_tokens', RefreshToken.deleteMany({ user: userId }));
    await run('password_reset_tokens', PasswordResetToken.deleteMany({ user: userId }));

    const tombstoneEmail = `deleted+${idString(customerId)}@deleted.elaya.local`;
    const customerUpdate = await Customer.updateOne(
        { _id: customerId },
        {
            $set: {
                vorname: ANONYMIZED_NAME,
                nachname: '',
                email: tombstoneEmail,
                telefon: '',
                geburtsdatum: null,
                strasse: '',
                plz: '',
                ort: '',
                land: '',
                // Keep elaycoins ledger for tracking; zero spendable balance.
                'elaycoins.balance': 0,
                account_deleted_at: new Date(),
                account_deletion_reason: 'customer_requested',
            },
        }
    );
    closed.customers_anonymized = customerUpdate.modifiedCount ?? 0;

    // Close login permanently. Scramble email so the address can re-register.
    const scrambledEmail = `deleted+${idString(userId)}.${crypto.randomBytes(6).toString('hex')}@deleted.elaya.local`;
    const randomPassword = crypto.randomBytes(32).toString('hex');
    const user = await User.findById(userId).select('+password');
    if (user) {
        user.email = scrambledEmail;
        user.password = randomPassword;
        user.status = USER_STATUS.GESPERRT;
        user.customer_id = customerId;
        user.name = ANONYMIZED_NAME;
        await user.save();
        closed.users_closed = 1;
    } else {
        closed.users_closed = 0;
    }

    const socketsDropped = disconnectUserSockets(userId);

    return {
        closed,
        anonymized,
        retained,
        sockets_disconnected: socketsDropped,
        mode: 'soft_delete_account_closed_history_retained',
    };
};

module.exports = {
    deleteCustomerAccount,
    ANONYMIZED_NAME,
};
