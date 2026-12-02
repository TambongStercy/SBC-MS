/**
 * 2026-12-02: approving a « Débloquer mes retraits » (fraud_hold) identity check now lifts the
 * fraud-engine hold (identity.service releaseHoldAfterIdentity). Checks approved before that left
 * the member held, and the app kept asking them to verify their identity at every withdrawal.
 * This lifts the hold for those members, with the same release, record and audit as the approval.
 * Read-only by default.
 *
 *   node dist/scripts/release-approved-identity-holds.js            dry run: lists what would change
 *   node dist/scripts/release-approved-identity-holds.js --apply    releases, records, tells the member
 *
 * Only the latest approved fraud_hold check of each member, never one already handled
 * (`holdRelease` set). Safe to run again.
 */
import mongoose from 'mongoose';
import { connectDB } from '../lib/db';
import { closeRedis } from '../lib/redis';
import { IdentityVerification } from '../database/models/identity-verification.model';
import { getRiskMember } from '../services/clients/risk.client';
import { releaseHoldAfterIdentity } from '../services/identity.service';
import { notifyMember } from '../services/notifier.service';
import { addSystemNote } from '../services/ticket.service';

async function main() {
    const apply = process.argv.includes('--apply');
    await connectDB();
    const rows = await IdentityVerification.find(
        { purpose: 'fraud_hold', status: 'approved', memberId: { $ne: null }, holdRelease: null },
        { memberId: 1, purpose: 1, ticketId: 1, decidedAt: 1, decisionReason: 1 },
    ).sort({ decidedAt: -1 }).lean();
    const seen = new Set<string>();
    const counts: Record<string, number> = { held: 0, not_held: 0, released: 0, failed: 0 };
    for (const v of rows) {
        if (seen.has(String(v.memberId))) continue;
        seen.add(String(v.memberId));
        const m = await getRiskMember(String(v.memberId));
        const held = m?.decision === 'hold';
        counts[held ? 'held' : 'not_held']++;
        process.stdout.write(`${v._id} approved ${v.decidedAt?.toISOString()} → ${held ? 'still held' : 'not held'}\n`);
        if (!apply || !held) continue;
        const out = await releaseHoldAfterIdentity(v, { type: 'system', name: 'release-approved-identity-holds' },
            `Identité vérifiée le ${v.decidedAt?.toISOString().slice(0, 10)} : ${v.decisionReason ?? ''}`.slice(0, 500));
        if (!out) continue;
        counts[out.result]++;
        if (out.result === 'released') {
            if (v.ticketId) await addSystemNote(v.ticketId, 'Votre identité a été vérifiée et vos retraits sont débloqués. Vous pouvez refaire votre retrait.', false);
            await notifyMember({
                userId: String(v.memberId), tag: `identity-${v._id}-released`, title: 'Retraits débloqués',
                body: 'Votre identité a été vérifiée : vos retraits sont débloqués.', path: '/wallet',
            });
        }
    }
    process.stdout.write(`members with an approved fraud_hold check not yet handled: ${seen.size}\n`);
    process.stdout.write(`${JSON.stringify(counts)}\n`);
    process.stdout.write(apply ? 'Written.\n' : 'Dry run: nothing written. Add --apply.\n');
    await mongoose.disconnect();
    await closeRedis();
}

main().then(() => process.exit(0)).catch((err) => { process.stderr.write(`${err?.stack || err}\n`); process.exit(1); });
