#!/usr/bin/env node
"use strict";

// Arizona Forestation DAO — console backend.
//
// Fixes from the on-chain review:
//   1. Serves the FULL canonical ABI (console/abi/ArizonaForestationDAO.json),
//      including createProposal 0xf6d47661 and ProposalCreated topic 0x963980e3,
//      so the console never depends on a lossy "recovered" ABI.
//   2. Indexes DAO events and keeps proposal status up to date on
//      executeProposal / timeoutProposal (ProposalExecuted / ProposalTimedOut),
//      plus milestone completion — and reconciles against the on-chain
//      proposals(id) flags so status cannot stay stale if a log is missed.
//
// The backend is READ-ONLY toward the chain: it never holds keys and never
// signs. All writes go through the user's wallet in the browser console.
//
// Run: npm run console   (http://127.0.0.1:8787)
// Env: ARIZONA_RPC_URL, ARIZONA_DAO_ADDRESS, ARIZONA_DEPLOY_BLOCK,
//      ARIZONA_CONSOLE_PORT, ARIZONA_CONSOLE_HOST, ARIZONA_POLL_MS,
//      ARIZONA_RECONCILE_MS, ARIZONA_LOG_CHUNK, ARIZONA_DATA_DIR

const http = require("http");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const config = require("./lib/config");
const { abi, iface, functions, events, assertRequiredSelectors } = require("./lib/selectors");
const store = require("./lib/store");
const { decodeLog, knownTopics, normalize } = require("./lib/decoder");
const calldata = require("./lib/calldata");

assertRequiredSelectors(); // fail fast if createProposal / ProposalCreated are missing

const STATE_FILE = path.join(config.dataDir, "state.json");
const PUBLIC_DIR = path.join(__dirname, "public");
const ETHERS_UMD = path.join(__dirname, "..", "node_modules", "ethers", "dist", "ethers.umd.min.js");

// ---------------------------------------------------------------------------
// State persistence
// ---------------------------------------------------------------------------

function loadState() {
    try {
        const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
        if (raw && raw.daoAddress && raw.daoAddress.toLowerCase() === config.daoAddress.toLowerCase()) {
            return raw;
        }
        console.log(`[state] existing state is for a different DAO address; starting fresh`);
    } catch {
        /* no state yet */
    }
    return null;
}

function saveState() {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const tmp = STATE_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, STATE_FILE);
}

let state = loadState();
let provider = null;
let dao = null;
let scanning = false;
let reconciling = false;

function getProvider() {
    if (!provider) {
        provider = new ethers.JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true });
        dao = new ethers.Contract(config.daoAddress, abi, provider);
    }
    return provider;
}

// ---------------------------------------------------------------------------
// Deployment-block discovery.
// Public RPCs prune historical state, so a naive binary search from block 0
// fails ("historical state not available"). Instead probe backwards from the
// head to find the available-state window, then binary search inside it.
// If the deployment predates the window, start at the oldest available block:
// the reconciler still reads EVERY proposal's authoritative on-chain state,
// so statuses stay correct even when early logs are unreachable.
// ---------------------------------------------------------------------------

async function findStartBlock() {
    if (state && state.startBlock > 0) return state.startBlock;
    if (config.deployBlock != null) return config.deployBlock;
    const p = getProvider();
    const latest = await p.getBlockNumber();
    const codeAt = async (block) => (await p.getCode(config.daoAddress, block)) !== "0x";
    if (!(await codeAt(latest))) {
        throw new Error(`no contract code at ${config.daoAddress} on ${config.rpcUrl} — wrong DAO address or chain?`);
    }
    let hi = latest;            // youngest block known to hold the code
    let boundary = null;        // block where code was absent (deploy is newer)
    let oldestAvailable = latest;
    for (const back of [1024, 16384, 262144, 2097152, 16777216]) {
        const b = Math.max(0, latest - back);
        let hasCode;
        try {
            hasCode = await codeAt(b);
        } catch {
            break; // historical state pruned beyond this point
        }
        oldestAvailable = b;
        if (hasCode) {
            hi = b;
            if (b === 0) break;
        } else {
            boundary = b;
            break;
        }
    }
    if (boundary != null) {
        let lo = boundary + 1;
        while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (await codeAt(mid)) hi = mid;
            else lo = mid + 1;
        }
        console.log(`[indexer] discovered deployment block ${lo}`);
        return lo;
    }
    console.log(`[indexer] deployment predates available RPC state; starting at block ${oldestAvailable} (reconciliation covers older proposals)`);
    return oldestAvailable;
}

// ---------------------------------------------------------------------------
// Event indexing
// ---------------------------------------------------------------------------

async function fetchLogsChunked(from, to) {
    const p = getProvider();
    const topics = [knownTopics()];
    let chunk = config.logChunkSize;
    const out = [];
    let cursor = from;
    while (cursor <= to) {
        const end = Math.min(cursor + chunk - 1, to);
        try {
            const logs = await p.getLogs({ address: config.daoAddress, fromBlock: cursor, toBlock: end, topics });
            out.push(...logs);
            cursor = end + 1;
            chunk = config.logChunkSize; // restore after a successful shrink
        } catch (err) {
            const msg = String(err && err.message || err);
            if (chunk > 128 && /range|too many|limit|exceed|more than/i.test(msg)) {
                chunk = Math.floor(chunk / 4);
                console.log(`[indexer] RPC range error; shrinking chunk to ${chunk}`);
                continue;
            }
            if (/historical state|not available|pruned|unknown block/i.test(msg)) {
                // Pruned range: skip it, but record it. The reconciler reads
                // authoritative on-chain state, so statuses remain correct.
                state.indexer.skippedRanges = state.indexer.skippedRanges || [];
                state.indexer.skippedRanges.push({ from: cursor, to: end, error: msg.slice(0, 160) });
                console.warn(`[indexer] skipping unreachable log range ${cursor}-${end}`);
                cursor = end + 1;
                chunk = config.logChunkSize;
                continue;
            }
            throw err;
        }
    }
    return out;
}

async function scanLogs() {
    if (scanning) return;
    scanning = true;
    try {
        if (!state.startBlock) {
            // Discovery failed earlier (e.g. RPC hiccup): retry before scanning.
            const sb = await findStartBlock();
            state.startBlock = sb;
            state.lastIndexedBlock = Math.max(state.lastIndexedBlock, sb - 1);
        }
        const p = getProvider();
        const latest = await p.getBlockNumber();
        let from = Math.max(state.startBlock, state.lastIndexedBlock + 1);
        if (from > latest) {
            state.indexer.mode = "live";
            state.indexer.lastError = null;
            return;
        }
        const logs = await fetchLogsChunked(from, latest);
        // Block timestamps only needed for ProposalCreated / milestone timing.
        const tsCache = new Map();
        const timestampOf = async (blockNumber) => {
            if (!tsCache.has(blockNumber)) {
                const block = await p.getBlock(blockNumber);
                tsCache.set(blockNumber, block ? Number(block.timestamp) : null);
            }
            return tsCache.get(blockNumber);
        };
        for (const log of logs) {
            const decoded = decodeLog(log);
            if (decoded.name === "ProposalCreated" || decoded.name === "MilestoneExecutedByRobot") {
                decoded.blockTimestamp = await timestampOf(log.blockNumber);
            }
            store.applyEvent(state, decoded, decoded.blockTimestamp ?? Math.floor(Date.now() / 1000));
        }
        state.lastIndexedBlock = latest;
        state.indexer.mode = "live";
        state.indexer.lastError = null;
        state.indexer.lastScanAt = new Date().toISOString();
        if (logs.length) console.log(`[indexer] applied ${logs.length} logs up to block ${latest}`);
        saveState();
    } catch (err) {
        state.indexer.mode = "error";
        state.indexer.lastError = String(err && err.shortMessage || err && err.message || err);
        console.error("[indexer] scan failed:", state.indexer.lastError);
    } finally {
        scanning = false;
    }
}

// ---------------------------------------------------------------------------
// On-chain reconciliation (authoritative status source)
// ---------------------------------------------------------------------------

async function reconcile() {
    if (reconciling) return;
    reconciling = true;
    try {
        getProvider();
        const now = Math.floor(Date.now() / 1000);
        const count = Number(await dao.proposalCount());
        state.proposalCount = count;
        for (let id = 1; id <= count; id++) {
            const p = await dao.proposals(id);
            store.applyOnChainProposal(state, id, {
                proposer: p.proposer,
                description: p.description,
                requestedFunds: p.requestedFunds.toString(),
                recipient: p.recipient,
                pqcProofHash: p.pqcProofHash,
                isEcoAndBambooMandate: p.isEcoAndBambooMandate,
                startTime: Number(p.startTime),
                votingMonthId: Number(p.votingMonthId),
                proposerLpWeight: p.proposerLpWeight.toString(),
                yesVotes: p.yesVotes.toString(),
                noVotes: p.noVotes.toString(),
                executed: p.executed,
                timedOut: p.timedOut,
                completed: p.completed,
                milestonesReleased: Number(p.milestonesReleased),
                lastMilestoneReleaseTime: Number(p.lastMilestoneReleaseTime),
            }, now);
        }
        // Verify the deployed bytecode actually binds the new constants.
        const [obs, verifier, unlocked] = await Promise.all([
            dao.OBS_TOKEN_ADDRESS(),
            dao.PQC_VERIFIER_ADDRESS(),
            dao.bondingCurveFundsUnlocked(),
        ]);
        const obsMatches = obs.toLowerCase() === config.obsTokenAddress.toLowerCase();
        const verifierMatches = verifier.toLowerCase() === config.pqcVerifierAddress.toLowerCase();
        state.bindings = {
            obsToken: obs,
            pqcVerifier: verifier,
            obsMatches,
            verifierMatches,
            redeployRequired: !obsMatches || !verifierMatches,
        };
        state.bondingCurveUnlocked = unlocked;
        store.recomputeStatuses(state, now);
        state.indexer.lastReconcileAt = new Date().toISOString();
        state.indexer.lastError = null;
        if (state.indexer.mode === "init" || state.indexer.mode === "offline") state.indexer.mode = "live";
        saveState();
    } catch (err) {
        state.indexer.lastError = String(err && err.shortMessage || err && err.message || err);
        if (state.indexer.mode !== "live") state.indexer.mode = "offline";
        console.error("[reconcile] failed:", state.indexer.lastError);
    } finally {
        reconciling = false;
    }
}

// ---------------------------------------------------------------------------
// HTTP API + static console
// ---------------------------------------------------------------------------

function json(res, code, body) {
    const data = JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(data);
}

function proposalList() {
    return Object.values(state.proposals).sort((a, b) => b.id - a.id);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let data = "";
        req.on("data", (c) => {
            data += c;
            if (data.length > 1e6) { reject(new Error("body too large")); req.destroy(); }
        });
        req.on("end", () => {
            try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); }
        });
        req.on("error", reject);
    });
}

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
};

function serveFile(res, filePath) {
    fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404); res.end("not found"); return; }
        res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
        res.end(data);
    });
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const p = url.pathname;
    try {
        if (p === "/api/config") {
            return json(res, 200, {
                ...config,
                rpcUrl: config.rpcUrl,
                selectors: [...functions.entries()].map(([selector, f]) => ({ selector, ...f })),
                eventTopics: [...events.entries()].map(([topic, e]) => ({ topic, ...e })),
                required: { functions: require("./lib/selectors").REQUIRED_FUNCTIONS, events: require("./lib/selectors").REQUIRED_EVENTS },
            });
        }
        if (p === "/api/abi") return json(res, 200, abi);
        if (p === "/api/state") {
            return json(res, 200, {
                chainId: state.chainId,
                daoAddress: state.daoAddress,
                startBlock: state.startBlock,
                lastIndexedBlock: state.lastIndexedBlock,
                proposalCount: state.proposalCount,
                memberCount: state.members.length,
                bondingCurveUnlocked: state.bondingCurveUnlocked,
                bindings: state.bindings,
                indexer: state.indexer,
                updatedAt: state.updatedAt,
            });
        }
        if (p === "/api/proposals") return json(res, 200, proposalList());
        if (p.startsWith("/api/proposals/")) {
            const id = p.split("/").pop();
            const prop = state.proposals[id];
            return prop ? json(res, 200, prop) : json(res, 404, { error: `proposal ${id} not indexed yet` });
        }
        if (p === "/api/events") {
            const limit = Math.min(Number(url.searchParams.get("limit") || 100), 500);
            return json(res, 200, state.events.slice(0, limit));
        }
        if (p === "/api/members") return json(res, 200, state.members);
        if (p === "/api/encode/create-proposal" && req.method === "POST") {
            const body = await readBody(req);
            const data = calldata.encodeCreateProposal(body);
            const decoded = calldata.decodeCreateProposal(data);
            return json(res, 200, {
                calldata: data,
                layout: calldata.describeCreateProposalLayout(data),
                decoded: { ...decoded, requestedFunds: decoded.requestedFunds.toString() },
            });
        }
        if (p === "/api/decode/calldata" && req.method === "POST") {
            const body = await readBody(req);
            const data = String(body.calldata || "");
            const selector = data.slice(0, 10).toLowerCase();
            const known = functions.get(selector);
            if (selector === calldata.CREATE_PROPOSAL_SELECTOR) {
                const decoded = calldata.decodeCreateProposal(data);
                return json(res, 200, {
                    selector,
                    function: known,
                    decoded: { ...decoded, requestedFunds: decoded.requestedFunds.toString() },
                    layout: calldata.describeCreateProposalLayout(data),
                });
            }
            if (known) {
                const decoded = iface.decodeFunctionData(known.name, data);
                return json(res, 200, { selector, function: known, decoded: Array.from(decoded).map(normalize) });
            }
            return json(res, 200, { selector, function: null, note: "selector not in ABI; raw send still available" });
        }
        if (p === "/api/call" && req.method === "POST") {
            const body = await readBody(req);
            getProvider();
            const result = await provider.call({ to: body.to || config.daoAddress, data: body.data });
            return json(res, 200, { result });
        }
        if (p === "/api/refresh" && req.method === "POST") {
            await scanLogs();
            await reconcile();
            return json(res, 200, { ok: state.indexer.mode === "live", indexer: state.indexer, proposalCount: state.proposalCount });
        }
        if (p === "/vendor/ethers.umd.min.js") return serveFile(res, ETHERS_UMD);
        if (p === "/" || p === "/index.html") return serveFile(res, path.join(PUBLIC_DIR, "index.html"));
        if (p.startsWith("/api/")) return json(res, 404, { error: "unknown endpoint" });
        // static files under public/ (no traversal)
        const rel = path.normalize(p).replace(/^([/\\])+/, "");
        const filePath = path.join(PUBLIC_DIR, rel);
        if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
        return serveFile(res, filePath);
    } catch (err) {
        return json(res, 400, { error: String(err && err.message || err) });
    }
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function start() {
    console.log("============================================");
    console.log("Arizona Forestation DAO — console backend");
    console.log("============================================");
    console.log(`DAO (config):   ${config.daoAddress}`);
    console.log(`OBS token:      ${config.obsTokenAddress}`);
    console.log(`PQC verifier:   ${config.pqcVerifierAddress}`);
    console.log(`RPC:            ${config.rpcUrl}`);
    console.log(`ABI entries:    ${abi.length} (createProposal 0xf6d47661, ProposalCreated 0x963980e3 included)`);

    try {
        const startBlock = await findStartBlock();
        if (!state) {
            state = store.initialState({ chainId: config.chainId, daoAddress: config.daoAddress, startBlock });
        } else {
            // Rescan a small overlap on startup to heal missed logs / micro-reorgs.
            state.lastIndexedBlock = Math.max(startBlock - 1, state.lastIndexedBlock - config.rescanOverlap);
        }
        saveState();
        await scanLogs();
        await reconcile();
    } catch (err) {
        console.error("[startup] chain sync unavailable:", String(err && err.message || err));
        if (!state) {
            state = store.initialState({ chainId: config.chainId, daoAddress: config.daoAddress, startBlock: config.deployBlock ?? 0 });
        }
        state.indexer.mode = "offline";
        state.indexer.lastError = String(err && err.message || err);
    }

    setInterval(() => { scanLogs().catch(() => {}); }, config.pollIntervalMs);
    setInterval(() => { reconcile().catch(() => {}); }, config.reconcileIntervalMs);

    server.listen(config.port, config.host, () => {
        console.log(`\nConsole:  http://${config.host}:${config.port}`);
        console.log(`API:      /api/state /api/proposals /api/events /api/abi /api/config`);
        console.log("Backend is read-only: transactions are signed by your wallet in the browser.\n");
    });
}

process.on("SIGINT", () => {
    console.log("\nSaving state and shutting down…");
    try { if (state) saveState(); } catch { /* best effort */ }
    process.exit(0);
});

start();
