"use strict";

const path = require("path");

// Chain and hardcoded bindings expected by contracts/ArizonaForestationDAO.sol.
const CHAIN_ID = 42161;
const CHAIN_NAME = "Arbitrum One";

const OBS_TOKEN_ADDRESS = "0x57f77AeD5605Be539C055A56fB267D38d794Ec4A";
const PQC_VERIFIER_ADDRESS = "0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588";
const ADMIN_ADDRESS = "0xaF570ce3b32D765b1236635B0f541a7487A1fB8e";

// Live production deployment (2026-12-22) bound to the addresses above.
const DEFAULT_DAO_ADDRESS = "0x2A9798212be072aC450e548D8520433DEF78aC80";

const config = {
    chainId: CHAIN_ID,
    chainName: CHAIN_NAME,
    rpcUrl: process.env.ARIZONA_RPC_URL || "https://arb1.arbitrum.io/rpc",
    daoAddress: process.env.ARIZONA_DAO_ADDRESS || DEFAULT_DAO_ADDRESS,
    obsTokenAddress: OBS_TOKEN_ADDRESS,
    pqcVerifierAddress: PQC_VERIFIER_ADDRESS,
    adminAddress: ADMIN_ADDRESS,
    host: process.env.ARIZONA_CONSOLE_HOST || "127.0.0.1",
    port: Number(process.env.ARIZONA_CONSOLE_PORT || 8787),
    // Indexer / reconciler cadence.
    pollIntervalMs: Number(process.env.ARIZONA_POLL_MS || 15000),
    reconcileIntervalMs: Number(process.env.ARIZONA_RECONCILE_MS || 30000),
    logChunkSize: Number(process.env.ARIZONA_LOG_CHUNK || 5000),
    // Optional explicit deployment block; otherwise discovered via binary search.
    deployBlock: process.env.ARIZONA_DEPLOY_BLOCK ? Number(process.env.ARIZONA_DEPLOY_BLOCK) : null,
    dataDir: process.env.ARIZONA_DATA_DIR || path.join(__dirname, "..", "data"),
    maxEvents: 500,
    // Blocks to rescan on startup (reorg / missed-log safety net).
    rescanOverlap: 64,
};

module.exports = config;
