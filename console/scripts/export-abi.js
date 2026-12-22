#!/usr/bin/env node
"use strict";

// Export the FULL compiler-generated ABI from the forge artifact into
// console/abi/ArizonaForestationDAO.json. Run after every `forge build`:
//
//   npm run abi:export
//
// This replaces any "recovered" ABI: it contains createProposal (0xf6d47661),
// the ProposalCreated event (topic 0x963980e3), and every other entry.

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const ARTIFACT = path.join(ROOT, "out", "ArizonaForestationDAO.sol", "ArizonaForestationDAO.json");
const OUT_DIR = path.join(__dirname, "..", "abi");
const OUT_FILE = path.join(OUT_DIR, "ArizonaForestationDAO.json");

function main() {
    if (!fs.existsSync(ARTIFACT)) {
        console.error(`Missing artifact ${ARTIFACT}. Run 'forge build' first.`);
        process.exit(1);
    }
    const artifact = JSON.parse(fs.readFileSync(ARTIFACT, "utf8"));
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(artifact.abi, null, 2) + "\n");

    // Sanity: the entries flagged missing in the review must be present.
    const { Interface } = require("ethers");
    const iface = new Interface(artifact.abi);
    const create = iface.getFunction("createProposal");
    const created = iface.getEvent("ProposalCreated");
    if (create.selector !== "0xf6d47661") throw new Error(`createProposal selector mismatch: ${create.selector}`);
    if (!created.topicHash.startsWith("0x963980e3")) throw new Error(`ProposalCreated topic mismatch: ${created.topicHash}`);

    console.log(`Wrote ${path.relative(ROOT, OUT_FILE)} (${artifact.abi.length} entries)`);
    console.log(`  createProposal  selector ${create.selector}`);
    console.log(`  ProposalCreated topic0   ${created.topicHash.slice(0, 10)}…`);
    console.log(`  issueMonthlyLp  selector ${iface.getFunction("issueMonthlyLp").selector}`);
    console.log(`  setMonthlyLpBalance selector ${iface.getFunction("setMonthlyLpBalance").selector}`);
}

main();
