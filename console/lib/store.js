"use strict";

// Pure proposal-state store. No I/O here so the status logic is unit-testable.
//
// Review finding: "executeProposal/timeoutProposal are named but status is not
// updated in the backend." The fix lives in applyEvent (ProposalExecuted /
// ProposalTimedOut / ProposalCompleted / MilestoneExecutedByRobot) plus
// applyOnChainProposal, which reconciles against the authoritative on-chain
// `proposals(id)` flags so status can never stay stale even if a log is missed.

const VOTING_PERIOD_SECONDS = 3 * 86400; // matches VOTING_PERIOD in the contract
const MILESTONES_COUNT = 3;

const STATUS = {
    ACTIVE: "Active",                     // voting open
    VOTING_ENDED: "VotingEnded",          // voting over; awaiting execute or timeout
    EXECUTED: "Executed",                 // executeProposal succeeded; milestones may follow
    TIMED_OUT: "TimedOut",                // timeoutProposal marked abandoned
    COMPLETED: "Completed",               // all 3 milestones released
};

function initialState({ chainId, daoAddress, startBlock }) {
    return {
        chainId,
        daoAddress,
        startBlock,
        lastIndexedBlock: startBlock - 1,
        proposalCount: 0,
        proposals: {},
        members: [],
        lpLedger: {},          // monthId (string) -> { address: amount (string) }
        bondingCurveUnlocked: false,
        events: [],            // recent decoded events, newest first
        bindings: null,        // on-chain constant check, filled by reconciler
        indexer: { mode: "init", lastError: null, lastScanAt: null, lastReconcileAt: null },
        updatedAt: null,
    };
}

function deriveStatus(p, nowSeconds) {
    if (p.completed) return STATUS.COMPLETED;
    if (p.executed && p.timedOut) {
        // The contract allows executeProposal after timeoutProposal; whichever
        // happened later (by block) wins. Fall back to Executed on ties.
        const eb = p.executedBlock ?? -1;
        const tb = p.timedOutBlock ?? -1;
        return tb > eb ? STATUS.TIMED_OUT : STATUS.EXECUTED;
    }
    if (p.executed) return STATUS.EXECUTED;
    if (p.timedOut) return STATUS.TIMED_OUT;
    if (p.startTime && nowSeconds > p.startTime + VOTING_PERIOD_SECONDS) return STATUS.VOTING_ENDED;
    return STATUS.ACTIVE;
}

function ensureProposal(state, id) {
    const key = String(id);
    if (!state.proposals[key]) {
        state.proposals[key] = {
            id: Number(id),
            proposer: null,
            description: null,
            requestedFunds: null,
            recipient: null,
            pqcProofHash: null,
            isEcoAndBambooMandate: null,
            startTime: null,
            votingMonthId: null,
            proposerLpWeight: null,
            yesVotes: "0",
            noVotes: "0",
            executed: false,
            timedOut: false,
            completed: false,
            milestonesReleased: 0,
            lastMilestoneReleaseTime: null,
            createdBlock: null,
            createdTx: null,
            executedBlock: null,
            executedTx: null,
            timedOutBlock: null,
            timedOutTx: null,
            status: STATUS.ACTIVE,
            history: [],
        };
    }
    return state.proposals[key];
}

function touch(state, p, entry) {
    p.history.push(entry);
    if (p.history.length > 100) p.history.shift();
}

function pushEvent(state, event) {
    const key = `${event.transactionHash}:${event.logIndex}`;
    if (state.events.some((e) => `${e.transactionHash}:${e.logIndex}` === key)) return;
    state.events.unshift(event);
    if (state.events.length > 500) state.events.pop();
}

// Apply one decoded event (see console/lib/decoder.js). `nowSeconds` defaults to
// wall clock; pass the block timestamp when known for deterministic status.
function applyEvent(state, decoded, nowSeconds = Math.floor(Date.now() / 1000)) {
    if (!decoded || !decoded.name) return;
    const { name, args, blockNumber, transactionHash } = decoded;
    const at = { block: blockNumber ?? null, tx: transactionHash ?? null };

    switch (name) {
        case "ProposalCreated": {
            const p = ensureProposal(state, args.proposalId);
            p.proposer = p.proposer ?? args.proposer;
            p.description = p.description ?? args.description;
            p.requestedFunds = p.requestedFunds ?? String(args.requestedFunds);
            p.pqcProofHash = p.pqcProofHash ?? args.pqcHash;
            p.isEcoAndBambooMandate = p.isEcoAndBambooMandate ?? args.isEcoAndBambooMandate;
            p.votingMonthId = p.votingMonthId ?? Number(args.votingMonthId);
            p.createdBlock = p.createdBlock ?? blockNumber ?? null;
            p.createdTx = p.createdTx ?? transactionHash ?? null;
            // startTime is not in the event; reconciler fills the exact value.
            if (p.startTime == null && decoded.blockTimestamp) p.startTime = decoded.blockTimestamp;
            touch(state, p, { type: "created", ...at });
            if (Number(args.proposalId) > state.proposalCount) state.proposalCount = Number(args.proposalId);
            break;
        }
        case "Voted": {
            const p = ensureProposal(state, args.proposalId);
            const voteKey = `${transactionHash}:${decoded.logIndex}`;
            p.appliedVoteLogs = p.appliedVoteLogs || {};
            if (!p.appliedVoteLogs[voteKey]) {
                p.appliedVoteLogs[voteKey] = true;
                const weight = BigInt(args.weight);
                if (args.support) p.yesVotes = (BigInt(p.yesVotes) + weight).toString();
                else p.noVotes = (BigInt(p.noVotes) + weight).toString();
            }
            touch(state, p, { type: "voted", voter: args.voter, support: args.support, ...at });
            break;
        }
        case "ProposalExecuted": {
            // FIX: update backend status on execute.
            const p = ensureProposal(state, args.proposalId);
            p.executed = true;
            p.executedBlock = blockNumber ?? p.executedBlock;
            p.executedTx = transactionHash ?? p.executedTx;
            touch(state, p, { type: "executed", ...at });
            break;
        }
        case "ProposalTimedOut": {
            // FIX: update backend status on timeout (idempotent on-chain too).
            const p = ensureProposal(state, args.proposalId);
            if (!p.timedOut) {
                p.timedOut = true;
                p.timedOutBlock = blockNumber ?? p.timedOutBlock;
                p.timedOutTx = transactionHash ?? p.timedOutTx;
                touch(state, p, { type: "timedOut", ...at });
            }
            break;
        }
        case "MilestoneExecutedByRobot": {
            const p = ensureProposal(state, args.proposalId);
            p.milestonesReleased = Math.max(p.milestonesReleased, Number(args.milestoneIndex));
            if (decoded.blockTimestamp) p.lastMilestoneReleaseTime = decoded.blockTimestamp;
            touch(state, p, { type: "milestone", index: Number(args.milestoneIndex), amount: String(args.amountReleased), ...at });
            break;
        }
        case "ProposalCompleted": {
            const p = ensureProposal(state, args.proposalId);
            p.completed = true;
            p.milestonesReleased = MILESTONES_COUNT;
            touch(state, p, { type: "completed", ...at });
            break;
        }
        case "MemberJoined": {
            const member = args.member;
            if (!state.members.includes(member)) state.members.push(member);
            break;
        }
        case "MonthlyLpIssued": {
            const month = String(args.monthId);
            state.lpLedger[month] = state.lpLedger[month] || {};
            state.lpLedger[month][args.member] = String(args.amount);
            break;
        }
        case "BondingCurveUnlocked": {
            state.bondingCurveUnlocked = true;
            break;
        }
        default:
            break;
    }

    if (args && args.proposalId !== undefined) {
        const p = state.proposals[String(args.proposalId)];
        if (p) p.status = deriveStatus(p, nowSeconds);
    }
    pushEvent(state, decoded);
    state.updatedAt = new Date().toISOString();
}

// Reconcile one proposal against the authoritative on-chain getter result.
// `fields` uses string/number/bool primitives (see backend.js for extraction).
function applyOnChainProposal(state, id, fields, nowSeconds = Math.floor(Date.now() / 1000)) {
    const p = ensureProposal(state, id);
    Object.assign(p, fields);
    p.status = deriveStatus(p, nowSeconds);
    if (Number(id) > state.proposalCount) state.proposalCount = Number(id);
    state.updatedAt = new Date().toISOString();
    return p;
}

function recomputeStatuses(state, nowSeconds = Math.floor(Date.now() / 1000)) {
    for (const p of Object.values(state.proposals)) {
        p.status = deriveStatus(p, nowSeconds);
    }
}

module.exports = {
    STATUS,
    VOTING_PERIOD_SECONDS,
    MILESTONES_COUNT,
    initialState,
    deriveStatus,
    ensureProposal,
    applyEvent,
    applyOnChainProposal,
    recomputeStatuses,
};
