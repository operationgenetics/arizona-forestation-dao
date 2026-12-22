"use strict";

// Offline regression tests for the console/backend fixes. No RPC, no chain.
// Run: npm run console:test

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const { abi, iface, functions, events, assertRequiredSelectors } = require("../lib/selectors");
const calldata = require("../lib/calldata");
const store = require("../lib/store");
const { decodeLog } = require("../lib/decoder");

const SAMPLE = {
    description: "Plant 10k bamboo — off-grid solar water loop",
    requestedFunds: 300n * 10n ** 18n,
    recipient: "0xaF570ce3b32D765b1236635B0f541a7487A1fB8e",
    pqcProofHash: "0x" + "ab".repeat(32),
    isEcoAndBambooMandate: true,
};

function newState() {
    return store.initialState({ chainId: 42161, daoAddress: "0x705e75701a014e23e43f4349D50497f4d78901df", startBlock: 100 });
}

function createdEvent(id = 1, block = 101, ts = 1_800_000_000) {
    return {
        name: "ProposalCreated",
        args: {
            proposalId: String(id),
            proposer: SAMPLE.recipient,
            requestedFunds: SAMPLE.requestedFunds.toString(),
            description: SAMPLE.description,
            pqcHash: SAMPLE.pqcProofHash,
            isEcoAndBambooMandate: true,
            votingMonthId: "69444",
        },
        blockNumber: block,
        transactionHash: "0x" + "11".repeat(32),
        logIndex: 0,
        blockTimestamp: ts,
    };
}

// ---------------------------------------------------------------------------
// 1. ABI completeness — the entries the review found missing
// ---------------------------------------------------------------------------

test("ABI contains createProposal 0xf6d47661 and all governance selectors", () => {
    assertRequiredSelectors(); // throws if anything required is missing
    assert.equal(functions.get("0xf6d47661").name, "createProposal");
    assert.equal(functions.get("0x883587d3").name, "issueMonthlyLp");
    assert.equal(functions.get("0x5aec71e3").name, "setMonthlyLpBalance");
    assert.equal(functions.get("0x0d61b519").name, "executeProposal");
    assert.equal(functions.get("0x19b21e58").name, "timeoutProposal");
    assert.equal(functions.get("0xf63d13d7").name, "joinDAO");
});

test("ABI contains ProposalCreated event with topic0 0x963980e3", () => {
    const match = [...events.entries()].find(([topic]) => topic.startsWith("0x963980e3"));
    assert.ok(match, "ProposalCreated topic missing");
    assert.equal(match[1].name, "ProposalCreated");
    assert.equal(iface.getEvent("ProposalCreated").topicHash, match[0]);
});

test("exported ABI matches the forge artifact (regenerate with npm run abi:export)", () => {
    const artifact = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "out", "ArizonaForestationDAO.sol", "ArizonaForestationDAO.json"), "utf8"));
    assert.deepStrictEqual(abi, artifact.abi);
});

// ---------------------------------------------------------------------------
// 2. createProposal raw calldata layout
// ---------------------------------------------------------------------------

test("createProposal calldata layout: head at 0x04, words at 0x24/0x44/0x64/0x84", () => {
    const data = calldata.encodeCreateProposal(SAMPLE);
    assert.equal(data.slice(0, 10), "0xf6d47661");
    // head word at 0x04: offset of the dynamic string (0xa0)
    assert.equal(BigInt(ethers.dataSlice(data, 0x04, 0x24)), 0xa0n);
    // requestedFunds at 0x24
    assert.equal(BigInt(ethers.dataSlice(data, 0x24, 0x44)), SAMPLE.requestedFunds);
    // recipient at 0x44 (right-aligned address)
    assert.equal(ethers.getAddress("0x" + ethers.dataSlice(data, 0x44, 0x64).slice(-40)), SAMPLE.recipient);
    // pqcProofHash at 0x64
    assert.equal(ethers.dataSlice(data, 0x64, 0x84), SAMPLE.pqcProofHash);
    // mandate flag at 0x84
    assert.equal(BigInt(ethers.dataSlice(data, 0x84, 0xa4)), 1n);
    // string length at 0xa4, body follows
    const len = Number(BigInt(ethers.dataSlice(data, 0xa4, 0xc4)));
    assert.equal(len, Buffer.byteLength(SAMPLE.description, "utf8"));
});

test("raw createProposal calldata round-trips through the manual decoder", () => {
    const data = calldata.encodeCreateProposal(SAMPLE);
    const decoded = calldata.decodeCreateProposal(data);
    assert.equal(decoded.description, SAMPLE.description);
    assert.equal(decoded.requestedFunds, SAMPLE.requestedFunds);
    assert.equal(decoded.recipient, SAMPLE.recipient);
    assert.equal(decoded.pqcProofHash, SAMPLE.pqcProofHash);
    assert.equal(decoded.isEcoAndBambooMandate, true);
    // unicode description survives
    const u = { ...SAMPLE, description: "Bambú 竹林 🌳 — off-grid" };
    assert.equal(calldata.decodeCreateProposal(calldata.encodeCreateProposal(u)).description, u.description);
});

test("decoder rejects wrong selector and truncated calldata", () => {
    const data = calldata.encodeCreateProposal(SAMPLE);
    assert.throws(() => calldata.decodeCreateProposal("0xdeadbeef" + data.slice(10)), /not createProposal/);
    assert.throws(() => calldata.decodeCreateProposal(data.slice(0, 2 + 0x60 * 2)), /too short/);
});

test("buildRawCalldata validates selector and word alignment", () => {
    const words = "00".repeat(32) + "11".repeat(32);
    assert.equal(calldata.buildRawCalldata("0xf6d47661", "0x" + words), "0xf6d47661" + words);
    assert.throws(() => calldata.buildRawCalldata("0xf6d476", "0x"), /4 bytes/);
    assert.throws(() => calldata.buildRawCalldata("0xf6d47661", "0x1234"), /whole 32-byte words/);
    assert.throws(() => calldata.buildRawCalldata("0xf6d47661", "0xzz"), /non-hex/);
});

// ---------------------------------------------------------------------------
// 3. Backend status updates on execute / timeout (the reported bug)
// ---------------------------------------------------------------------------

test("ProposalCreated → Active; ProposalExecuted event updates status to Executed", () => {
    const state = newState();
    store.applyEvent(state, createdEvent(), 1_800_000_000);
    assert.equal(state.proposals["1"].status, "Active");

    store.applyEvent(state, {
        name: "ProposalExecuted",
        args: { proposalId: "1" },
        blockNumber: 500,
        transactionHash: "0x" + "22".repeat(32),
        logIndex: 1,
    }, 1_800_400_000);

    const p = state.proposals["1"];
    assert.equal(p.executed, true);
    assert.equal(p.status, "Executed");
    assert.equal(p.executedTx, "0x" + "22".repeat(32));
    assert.equal(p.executedBlock, 500);
});

test("ProposalTimedOut event updates status to TimedOut (idempotent)", () => {
    const state = newState();
    store.applyEvent(state, createdEvent(), 1_800_000_000);
    const timeoutLog = {
        name: "ProposalTimedOut",
        args: { proposalId: "1" },
        blockNumber: 600,
        transactionHash: "0x" + "33".repeat(32),
        logIndex: 2,
    };
    store.applyEvent(state, timeoutLog, 1_800_400_000);
    assert.equal(state.proposals["1"].status, "TimedOut");
    assert.equal(state.proposals["1"].timedOut, true);
    // duplicate delivery must not duplicate history
    const historyLen = state.proposals["1"].history.length;
    store.applyEvent(state, timeoutLog, 1_800_400_000);
    assert.equal(state.proposals["1"].history.length, historyLen);
    assert.equal(state.proposals["1"].status, "TimedOut");
});

test("voting end without execute/timeout → VotingEnded; milestones → Completed", () => {
    const state = newState();
    const ts = 1_800_000_000;
    store.applyEvent(state, createdEvent(1, 101, ts), ts);
    store.recomputeStatuses(state, ts + 3 * 86400 + 1);
    assert.equal(state.proposals["1"].status, "VotingEnded");

    store.applyEvent(state, { name: "ProposalExecuted", args: { proposalId: "1" }, blockNumber: 700, transactionHash: "0x" + "44".repeat(32), logIndex: 3 }, ts + 4 * 86400);
    for (let i = 1; i <= 3; i++) {
        store.applyEvent(state, {
            name: "MilestoneExecutedByRobot",
            args: { proposalId: "1", milestoneIndex: String(i), amountReleased: "100", recipient: SAMPLE.recipient, mandateEnforced: "" },
            blockNumber: 700 + i, transactionHash: "0x" + "55".repeat(32), logIndex: 3 + i,
        }, ts + 4 * 86400 + i);
    }
    assert.equal(state.proposals["1"].milestonesReleased, 3);
    store.applyEvent(state, { name: "ProposalCompleted", args: { proposalId: "1" }, blockNumber: 704, transactionHash: "0x" + "66".repeat(32), logIndex: 7 }, ts + 5 * 86400);
    assert.equal(state.proposals["1"].status, "Completed");
});

test("reconciliation with on-chain flags heals stale event-derived status", () => {
    const state = newState();
    store.applyEvent(state, createdEvent(), 1_800_000_000);
    assert.equal(state.proposals["1"].status, "Active");
    // Backend missed the ProposalExecuted log; reconciler reads proposals(id).
    store.applyOnChainProposal(state, 1, {
        proposer: SAMPLE.recipient,
        description: SAMPLE.description,
        requestedFunds: SAMPLE.requestedFunds.toString(),
        recipient: SAMPLE.recipient,
        pqcProofHash: SAMPLE.pqcProofHash,
        isEcoAndBambooMandate: true,
        startTime: 1_800_000_000,
        votingMonthId: 69444,
        proposerLpWeight: (100n * 10n ** 18n).toString(),
        yesVotes: (100n * 10n ** 18n).toString(),
        noVotes: "0",
        executed: true,
        timedOut: false,
        completed: false,
        milestonesReleased: 0,
        lastMilestoneReleaseTime: 1_800_400_000,
    }, 1_800_400_000);
    assert.equal(state.proposals["1"].status, "Executed");

    // …and the same for timeout:
    store.applyOnChainProposal(state, 1, { executed: false, timedOut: true }, 1_800_500_000);
    assert.equal(state.proposals["1"].status, "TimedOut");
});

test("Voted events accumulate weight once per log (rescan-safe)", () => {
    const state = newState();
    store.applyEvent(state, createdEvent(), 1_800_000_000);
    const vote = {
        name: "Voted",
        args: { proposalId: "1", voter: SAMPLE.recipient, support: true, weight: (100n * 10n ** 18n).toString(), monthId: "69444" },
        blockNumber: 200, transactionHash: "0x" + "77".repeat(32), logIndex: 1,
    };
    store.applyEvent(state, vote, 1_800_000_100);
    store.applyEvent(state, vote, 1_800_000_100); // rescan overlap duplicate
    assert.equal(state.proposals["1"].yesVotes, (100n * 10n ** 18n).toString());
});

// ---------------------------------------------------------------------------
// 4. Topic decoding of ProposalCreated (0x963980e3) end-to-end
// ---------------------------------------------------------------------------

test("decodeLog decodes a real ProposalCreated log by topic 0x963980e3", () => {
    const fragment = iface.getEvent("ProposalCreated");
    const encoded = iface.encodeEventLog(fragment, [
        1n, SAMPLE.recipient, SAMPLE.requestedFunds, SAMPLE.description, SAMPLE.pqcProofHash, true, 69444n,
    ]);
    assert.ok(encoded.topics[0].startsWith("0x963980e3"));
    const decoded = decodeLog({
        topics: encoded.topics,
        data: encoded.data,
        blockNumber: 101,
        transactionHash: "0x" + "11".repeat(32),
        index: 0,
        address: "0x705e75701a014e23e43f4349D50497f4d78901df",
    });
    assert.equal(decoded.name, "ProposalCreated");
    assert.equal(decoded.args.proposalId, "1");
    assert.equal(decoded.args.proposer, SAMPLE.recipient);
    assert.equal(decoded.args.description, SAMPLE.description);
    assert.equal(decoded.args.requestedFunds, SAMPLE.requestedFunds.toString());
    assert.equal(decoded.args.isEcoAndBambooMandate, true);

    // …and the store ingests it:
    const state = newState();
    store.applyEvent(state, { ...decoded, blockTimestamp: 1_800_000_000 }, 1_800_000_000);
    assert.equal(state.proposals["1"].status, "Active");
    assert.equal(state.proposals["1"].votingMonthId, 69444);
});

test("unknown topics degrade gracefully instead of crashing the indexer", () => {
    const decoded = decodeLog({
        topics: ["0x" + "ee".repeat(32)],
        data: "0x",
        blockNumber: 1,
        transactionHash: "0x" + "88".repeat(32),
        index: 0,
    });
    assert.equal(decoded.name, "Unknown");
    const state = newState();
    store.applyEvent(state, decoded); // must not throw
});
