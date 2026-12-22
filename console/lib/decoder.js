"use strict";

// Event-log decoding against the FULL canonical ABI. This is what makes the
// ProposalCreated topic 0x963980e3 decodable by name/args instead of raw-topic
// guesswork (the review found it missing from the recovered ABI).

const { iface, events } = require("./selectors");

function normalize(value) {
    if (typeof value === "bigint") return value.toString();
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === "object" && value.constructor && value.constructor.name === "Result") {
        return Array.from(value).map(normalize);
    }
    return value;
}

// log: ethers Log { topics, data, blockNumber, transactionHash, index, ... }
// Returns { name, signature, topic, args, blockNumber, transactionHash, logIndex }
// or a minimal Unknown record when the topic is not in the ABI.
function decodeLog(log) {
    const base = {
        blockNumber: log.blockNumber,
        transactionHash: log.transactionHash,
        logIndex: log.index ?? log.logIndex ?? null,
        address: log.address,
    };
    let parsed;
    try {
        parsed = iface.parseLog({ topics: log.topics, data: log.data });
    } catch {
        parsed = null;
    }
    if (!parsed) {
        return { ...base, name: "Unknown", topic: log.topics[0] ?? null, args: { data: log.data } };
    }
    const args = {};
    parsed.fragment.inputs.forEach((input, i) => {
        args[input.name || `arg${i}`] = normalize(parsed.args[i]);
    });
    return { ...base, name: parsed.name, signature: parsed.signature, topic: parsed.topic, args };
}

function knownTopics() {
    return [...events.keys()];
}

module.exports = { decodeLog, normalize, knownTopics };
