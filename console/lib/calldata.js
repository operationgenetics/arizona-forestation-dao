"use strict";

// Raw-calldata helpers for the console.
//
// createProposal (selector 0xf6d47661) calldata layout, as observed on-chain:
//   0x00  4-byte selector
//   0x04  head word: offset of the dynamic string (0xa0 for a single string arg)
//   0x24  requestedFunds (uint256)
//   0x44  recipient (address, right-aligned in the word)
//   0x64  pqcProofHash (bytes32)
//   0x84  isEcoAndBambooMandate (bool)
//   0xa4  string length, followed by the UTF-8 bytes (padded to 32)
//
// encodeCreateProposal uses the canonical ABI; decodeCreateProposal parses the
// raw layout directly so the console can inspect/verify manually-built calldata
// even without relying on ABI recovery.

const { AbiCoder, getAddress, getBytes, hexlify, dataSlice, toBeHex } = require("ethers");
const { iface } = require("./selectors");

const CREATE_PROPOSAL_SELECTOR = "0xf6d47661";

function encodeCreateProposal({ description, requestedFunds, recipient, pqcProofHash, isEcoAndBambooMandate }) {
    return iface.encodeFunctionData("createProposal", [
        description,
        BigInt(requestedFunds),
        getAddress(recipient),
        pqcProofHash,
        Boolean(isEcoAndBambooMandate),
    ]);
}

function wordAt(bytes, offset) {
    if (offset + 32 > bytes.length) {
        throw new Error(`calldata too short: word at 0x${offset.toString(16)} out of bounds`);
    }
    return hexlify(bytes.slice(offset, offset + 32));
}

// Parse raw 0xf6d47661 calldata without the ABI (layout above).
function decodeCreateProposal(data) {
    const bytes = getBytes(data);
    const selector = hexlify(bytes.slice(0, 4));
    if (selector !== CREATE_PROPOSAL_SELECTOR) {
        throw new Error(`not createProposal calldata: selector ${selector} (expected ${CREATE_PROPOSAL_SELECTOR})`);
    }
    const stringOffset = Number(BigInt(wordAt(bytes, 0x04)));
    const requestedFunds = BigInt(wordAt(bytes, 0x24));
    const recipient = getAddress("0x" + wordAt(bytes, 0x44).slice(-40));
    const pqcProofHash = wordAt(bytes, 0x64);
    const isEcoAndBambooMandate = BigInt(wordAt(bytes, 0x84)) !== 0n;

    // Dynamic string: offset is relative to the start of the argument block (0x04).
    const strStart = 0x04 + stringOffset;
    const strLen = Number(BigInt(wordAt(bytes, strStart)));
    if (strStart + 32 + strLen > bytes.length) {
        throw new Error("calldata too short: string body out of bounds");
    }
    const description = new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(strStart + 32, strStart + 32 + strLen));

    return { description, requestedFunds, recipient, pqcProofHash, isEcoAndBambooMandate };
}

// Human-readable word table for the raw-calldata entry in the UI.
function describeCreateProposalLayout(data) {
    const bytes = getBytes(data);
    const rows = [];
    const push = (offset, label) => {
        if (offset + 32 <= bytes.length) rows.push({ offset: "0x" + offset.toString(16).padStart(2, "0"), label, word: wordAt(bytes, offset) });
    };
    push(0x04, "string offset (head)");
    push(0x24, "requestedFunds");
    push(0x44, "recipient");
    push(0x64, "pqcProofHash");
    push(0x84, "isEcoAndBambooMandate");
    const stringOffset = Number(BigInt(wordAt(bytes, 0x04)));
    push(0x04 + stringOffset, "string length");
    return { selector: hexlify(bytes.slice(0, 4)), rows };
}

// Build arbitrary raw calldata: 4-byte selector + concatenated ABI words.
function buildRawCalldata(selector, argsHex = "0x") {
    if (!/^0x[0-9a-fA-F]{8}$/.test(selector)) {
        throw new Error("selector must be 4 bytes of hex, e.g. 0xf6d47661");
    }
    const args = argsHex.startsWith("0x") ? argsHex.slice(2) : argsHex;
    if (!/^[0-9a-fA-F]*$/.test(args)) {
        throw new Error("args contain non-hex characters");
    }
    if (args.length % 64 !== 0) {
        throw new Error("args must be whole 32-byte words (hex length multiple of 64)");
    }
    return selector.toLowerCase() + args.toLowerCase();
}

// Encode any ABI function from JSON-ish args (used by the raw entry's encoder).
function encodeFunction(nameOrSignature, args) {
    return iface.encodeFunctionData(nameOrSignature, args);
}

module.exports = {
    CREATE_PROPOSAL_SELECTOR,
    encodeCreateProposal,
    decodeCreateProposal,
    describeCreateProposalLayout,
    buildRawCalldata,
    encodeFunction,
};
