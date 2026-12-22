"use strict";

// Canonical ABI loading + selector/topic maps.
//
// The on-chain review found that the *recovered* ABI was missing:
//   - createProposal            selector 0xf6d47661
//   - ProposalCreated (event)   topic0   0x963980e3
// This module loads the FULL compiler-generated ABI (exported from the forge
// artifact by console/scripts/export-abi.js) and asserts those entries exist,
// so the console can never silently lose them again.

const { Interface } = require("ethers");
const abi = require("../abi/ArizonaForestationDAO.json");

const iface = new Interface(abi);

// selector (4-byte hex) -> { name, signature }
const functions = new Map();
// topic0 (32-byte hex) -> { name, signature }
const events = new Map();

for (const frag of iface.fragments) {
    if (frag.type === "function") {
        functions.set(frag.selector, { name: frag.name, signature: frag.format("sighash") });
    } else if (frag.type === "event") {
        events.set(frag.topicHash, { name: frag.name, signature: frag.format("sighash") });
    }
}

// Entries flagged as wrong/missing in the review. Verified against the source:
//   createProposal(string,uint256,address,bytes32,bool)      -> 0xf6d47661
//   issueMonthlyLp()            ("claim monthly LP")         -> 0x883587d3
//   setMonthlyLpBalance(address,uint256,uint256) (admin)     -> 0x5aec71e3
//   ProposalCreated(uint256,address,uint256,string,bytes32,bool,uint256)
//                                                          -> 0x963980e3
const REQUIRED_FUNCTIONS = {
    "0xf6d47661": "createProposal",
    "0x883587d3": "issueMonthlyLp",
    "0x5aec71e3": "setMonthlyLpBalance",
    "0xf63d13d7": "joinDAO",
    "0x0d61b519": "executeProposal",
    "0x19b21e58": "timeoutProposal",
    "0xc9d27afe": "vote",
};

const REQUIRED_EVENTS = {
    "0x963980e3": "ProposalCreated",
    "0x712ae138": "ProposalExecuted",
    "0x54b873b5": "ProposalTimedOut",
};

function assertRequiredSelectors() {
    for (const [selector, name] of Object.entries(REQUIRED_FUNCTIONS)) {
        const entry = functions.get(selector);
        if (!entry || entry.name !== name) {
            throw new Error(`ABI is missing required function ${name} (${selector}) — regenerate with: npm run abi:export`);
        }
    }
    for (const [prefix, name] of Object.entries(REQUIRED_EVENTS)) {
        const match = [...events.entries()].find(([topic]) => topic.startsWith(prefix));
        if (!match || match[1].name !== name) {
            throw new Error(`ABI is missing required event ${name} (${prefix}) — regenerate with: npm run abi:export`);
        }
    }
}

// Resolve a 4-byte selector or a full 32-byte topic to its signature.
function lookup(hex) {
    const h = hex.toLowerCase();
    if (functions.has(h)) return { kind: "function", ...functions.get(h) };
    if (events.has(h)) return { kind: "event", ...events.get(h) };
    if (h.length === 10) {
        // topic0 given as 4-byte prefix (e.g. 0x963980e3)
        for (const [topic, entry] of events) {
            if (topic.startsWith(h)) return { kind: "event", topic, ...entry };
        }
    }
    return null;
}

module.exports = { abi, iface, functions, events, REQUIRED_FUNCTIONS, REQUIRED_EVENTS, assertRequiredSelectors, lookup };
