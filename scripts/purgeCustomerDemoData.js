/**
 * Lists / purges demo & test residue that must not be visible to customers.
 *
 * Default is dry-run (report only). Pass --apply to make changes.
 *
 * What it does:
 * 1. Marks known demo customers / seed emails (does not delete medical charts)
 * 2. Flags studios matching demo/test naming as is_demo=true (hides from /studios/public)
 * 3. Prints aktiv studios still visible to customers for manual review
 *
 * Usage:
 *   node scripts/purgeCustomerDemoData.js
 *   node scripts/purgeCustomerDemoData.js --apply
 */
require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Customer = require('../models/customerModel');
const User = require('../models/userModel');
const Case = require('../models/caseModel');
const Studio = require('../models/studioModel');
const { STUDIO_STATUS, USER_STATUS } = require('../config/constants');

const APPLY = process.argv.includes('--apply');

const DEMO_EMAILS = [
    'demo.tribal@elaya.ch',
];

const DEMO_EMAIL_PATTERNS = [/@seed\.elaya\.test$/i, /^pagtest-/i, /^demo\./i];

const DEMO_STUDIO_CODE_PATTERNS = [/^DEMO/i, /^TEST/i, /^SEED/i];

const run = async () => {
    await connectDB();
    console.log(APPLY ? 'MODE: APPLY' : 'MODE: dry-run (pass --apply to write)');

    const customers = await Customer.find({
        $or: [
            { email: { $in: DEMO_EMAILS } },
            ...DEMO_EMAIL_PATTERNS.map((re) => ({ email: re })),
        ],
    })
        .select('_id email vorname nachname user')
        .lean();

    console.log(`\nDemo/test customers found: ${customers.length}`);
    for (const c of customers) {
        console.log(`  - ${c.email} (${c.vorname} ${c.nachname}) id=${c._id}`);
        if (APPLY) {
            await Customer.updateOne(
                { _id: c._id },
                {
                    $set: {
                        vorname: 'Demo',
                        nachname: 'Konto',
                        telefon: '',
                        notizen: 'Marked non-public demo residue',
                    },
                }
            );
            if (c.user) {
                await User.updateOne(
                    { _id: c.user },
                    { $set: { status: USER_STATUS.GESPERRT } }
                );
            }
            const demoCases = await Case.countDocuments({ customer: c._id });
            console.log(`    locked login; cases left for studio review: ${demoCases}`);
        }
    }

    const studios = await Studio.find({
        $or: [
            { is_demo: true },
            ...DEMO_STUDIO_CODE_PATTERNS.map((re) => ({ studio_code: re })),
            { firma: /demo|test studio|seed/i },
        ],
    })
        .select('_id firma studio_code status is_demo')
        .lean();

    console.log(`\nDemo/test studios matched: ${studios.length}`);
    for (const s of studios) {
        console.log(
            `  - ${s.studio_code} / ${s.firma} status=${s.status} is_demo=${Boolean(s.is_demo)}`
        );
        if (APPLY) {
            await Studio.updateOne({ _id: s._id }, { $set: { is_demo: true } });
        }
    }

    const publicStudios = await Studio.find({
        status: STUDIO_STATUS.AKTIV,
        is_demo: { $ne: true },
    })
        .select('firma studio_code')
        .sort({ firma: 1 })
        .lean();

    console.log(`\nStudios still visible to customers (aktiv, not demo): ${publicStudios.length}`);
    for (const s of publicStudios) {
        console.log(`  - ${s.studio_code} / ${s.firma}`);
    }

    console.log(
        '\nReview the list above. If any should be hidden from customers, set is_demo=true in Super Admin/DB.'
    );

    await mongoose.disconnect();
};

run().catch(async (err) => {
    console.error(err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
