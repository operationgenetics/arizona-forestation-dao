"use strict";
/* global ethers */

// Arizona Forestation DAO console.
// - Uses the FULL canonical ABI served by the backend (/api/abi), which includes
//   createProposal (0xf6d47661) and ProposalCreated (topic 0x963980e3).
// - Offers a raw-calldata entry so any selector can be called even if an ABI
//   recovered elsewhere is incomplete.
// - Proposal statuses come from the backend, which updates them on
//   execute/timeout events and reconciles with on-chain state.

const $ = (id) => document.getElementById(id);
const CHAIN_ID = 42161;
const CHAIN_HEX = "0xa4b1";

let config = null;
let iface = null;
let abi = null;
let walletProvider = null;
let signer = null;
let account = null;
let writeContract = null;
let daoAddress = null;
let currentMonth = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(msg) {
    const el = $("txLog");
    const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
    el.textContent = (el.textContent ? el.textContent + "\n" : "") + line;
    el.scrollTop = el.scrollHeight;
    console.log(msg);
}

function shortAddr(a) { return a ? `${a.slice(0, 8)}…${a.slice(-6)}` : "–"; }

function fmtUnits(v, decimals = 18) {
    try {
        const s = ethers.formatUnits(BigInt(v), decimals);
        return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
    } catch { return String(v); }
}

function jsonSafe(v) {
    return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2);
}

function errMsg(err) {
    if (!err) return "unknown error";
    if (err.shortMessage) return err.shortMessage;
    if (err.reason) return err.reason;
    if (err.data && iface) {
        try { const parsed = iface.parseError(err.data); if (parsed) return `${parsed.name}(${parsed.args.join(", ")})`; } catch { /* ignore */ }
    }
    return err.message || String(err);
}

async function api(path, opts) {
    const res = await fetch(path, opts);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `${path} → HTTP ${res.status}`);
    return body;
}

// Read via backend RPC proxy (works without a wallet, avoids CORS issues).
async function readContract(fnName, args = []) {
    const data = iface.encodeFunctionData(fnName, args);
    const { result } = await api("/api/call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: daoAddress, data }),
    });
    return iface.decodeFunctionResult(fnName, result);
}

async function refreshBackend() {
    try { await api("/api/refresh", { method: "POST" }); } catch (e) { log("backend refresh: " + errMsg(e)); }
}

async function afterWrite(receipt) {
    log(`confirmed in block ${receipt.blockNumber} (gas ${receipt.gasUsed})`);
    await refreshBackend();
    await Promise.all([loadProposals(), loadEvents(), loadState(), loadMembership()]);
}

async function sendWrite(label, fn) {
    if (!signer) { log("Connect a wallet first."); return; }
    try {
        log(`${label}: sending…`);
        const tx = await fn();
        log(`${label}: tx ${tx.hash} — waiting for confirmation…`);
        const receipt = await tx.wait();
        await afterWrite(receipt);
        return receipt;
    } catch (err) {
        log(`${label} FAILED: ${errMsg(err)}`);
        throw err;
    }
}

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

async function connectWallet() {
    if (!window.ethereum) { log("No injected wallet found. Install MetaMask (or use a wallet-injected browser)."); return; }
    try {
        walletProvider = new ethers.BrowserProvider(window.ethereum);
        const accounts = await walletProvider.send("eth_requestAccounts", []);
        account = ethers.getAddress(accounts[0]);
        const net = await walletProvider.getNetwork();
        if (Number(net.chainId) !== CHAIN_ID) {
            log(`Wallet on chain ${net.chainId}; switching to Arbitrum One…`);
            try {
                await walletProvider.send("wallet_switchEthereumChain", [{ chainId: CHAIN_HEX }]);
            } catch (e) {
                if (e.code === 4902 || (e.info && e.info.error && e.info.error.code === 4902)) {
                    await walletProvider.send("wallet_addEthereumChain", [{
                        chainId: CHAIN_HEX, chainName: "Arbitrum One",
                        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
                        rpcUrls: ["https://arb1.arbitrum.io/rpc"],
                        blockExplorerUrls: ["https://arbiscan.io"],
                    }]);
                } else { throw e; }
            }
            walletProvider = new ethers.BrowserProvider(window.ethereum);
        }
        signer = await walletProvider.getSigner();
        writeContract = new ethers.Contract(daoAddress, abi, signer);
        $("account").textContent = shortAddr(account);
        $("connectBtn").textContent = "Connected ✓";
        log(`wallet connected: ${account} on Arbitrum One`);
        await loadMembership();
    } catch (err) {
        log("wallet connect failed: " + errMsg(err));
    }
}

// ---------------------------------------------------------------------------
// Membership / LP panel
// ---------------------------------------------------------------------------

async function loadMembership() {
    try {
        const [month, vault, unlocked] = await Promise.all([
            readContract("getCurrentMonthId"),
            readContract("getVaultBalance"),
            readContract("bondingCurveFundsUnlocked"),
        ]);
        currentMonth = Number(month[0]);
        $("monthId").textContent = String(currentMonth);
        $("vaultBalance").textContent = fmtUnits(vault[0]);
        $("curveStatus").textContent = unlocked[0] ? "unlocked ✓" : "locked (needs 5B DAI raised)";
        if (account) {
            const [weight, member] = await Promise.all([
                readContract("getVotingWeight", [account, currentMonth]),
                readContract("isMember", [account]),
            ]);
            const w = fmtUnits(weight[0]);
            $("lpWeight").textContent = `${w} LP${weight[0] >= 50n * 10n ** 18n ? " ✓ (can propose)" : " (need ≥ 50 to propose)"}`;
            $("isMember").textContent = member[0] ? "yes" : "no — join, then claim monthly LP";
        } else {
            $("lpWeight").textContent = "connect wallet";
            $("isMember").textContent = "–";
        }
    } catch (err) {
        log("membership read failed: " + errMsg(err));
    }
}

// ---------------------------------------------------------------------------
// Create proposal
// ---------------------------------------------------------------------------

function proposalFormValues() {
    const description = $("pDescription").value.trim();
    const fundsRaw = $("pFunds").value.trim();
    const recipient = $("pRecipient").value.trim();
    const hash = $("pHash").value.trim();
    const mandate = $("pMandate").checked;
    if (!description) throw new Error("description required");
    if (!fundsRaw || Number(fundsRaw) <= 0) throw new Error("requested funds must be > 0 OBS");
    if (!ethers.isAddress(recipient)) throw new Error("recipient must be a valid address");
    if (!ethers.isHexString(hash, 32)) throw new Error("pqcProofHash must be 32-byte hex");
    if (!mandate) throw new Error("eco & bamboo mandate must be confirmed (true)");
    return {
        description,
        requestedFunds: ethers.parseUnits(fundsRaw, 18),
        recipient: ethers.getAddress(recipient),
        pqcProofHash: hash,
        isEcoAndBambooMandate: mandate,
    };
}

function encodeProposalCalldata(v) {
    return iface.encodeFunctionData("createProposal", [
        v.description, v.requestedFunds, v.recipient, v.pqcProofHash, v.isEcoAndBambooMandate,
    ]);
}

function renderLayout(data) {
    try {
        const rows = [];
        const word = (off, label) => {
            if (data.length >= 2 + (off + 32) * 2) rows.push(`0x${off.toString(16).padStart(2, "0")}  ${label.padEnd(24)} ${ethers.dataSlice(data, off, off + 32)}`);
        };
        rows.push(`selector ${data.slice(0, 10)}  (createProposal)`);
        word(0x04, "string offset (head)");
        word(0x24, "requestedFunds");
        word(0x44, "recipient");
        word(0x64, "pqcProofHash");
        word(0x84, "isEcoAndBambooMandate");
        const strOff = Number(BigInt(ethers.dataSlice(data, 0x04, 0x24)));
        word(0x04 + strOff, "string length");
        return rows.join("\n");
    } catch (e) { return "layout: " + errMsg(e); }
}

function updateRawBox() {
    if (!$("rawMode").checked) return;
    try {
        const data = encodeProposalCalldata(proposalFormValues());
        $("pCalldata").value = data;
        $("pLayout").textContent = renderLayout(data);
    } catch (e) {
        $("pLayout").textContent = e.message;
    }
}

async function createProposal() {
    let v;
    try { v = proposalFormValues(); } catch (e) { log("createProposal: " + e.message); return; }
    if ($("rawMode").checked) {
        const data = $("pCalldata").value.trim() || encodeProposalCalldata(v);
        if (!data.toLowerCase().startsWith("0xf6d47661")) {
            log("raw calldata selector is not 0xf6d47661 (createProposal) — refusing");
            return;
        }
        await sendWrite("createProposal (raw 0xf6d47661)", () => signer.sendTransaction({ to: daoAddress, data }));
    } else {
        await sendWrite("createProposal", () => writeContract.createProposal(
            v.description, v.requestedFunds, v.recipient, v.pqcProofHash, v.isEcoAndBambooMandate));
    }
}

// ---------------------------------------------------------------------------
// Proposals table (backend statuses)
// ---------------------------------------------------------------------------

async function loadProposals() {
    try {
        const proposals = await api("/api/proposals");
        const tbody = $("proposalsTable").querySelector("tbody");
        tbody.innerHTML = "";
        if (!proposals.length) {
            tbody.innerHTML = `<tr><td colspan="8" class="note">No proposals indexed yet.</td></tr>`;
            return;
        }
        for (const p of proposals) {
            const tr = document.createElement("tr");
            const canVote = p.status === "Active";
            const canExec = p.status === "VotingEnded";
            const canTimeout = p.status === "VotingEnded";
            tr.innerHTML = `
                <td>${p.id}</td>
                <td title="${p.proposer || ""}">${shortAddr(p.proposer)}</td>
                <td class="desc" title="${(p.description || "").replace(/"/g, "&quot;")}">${p.description || "…"}</td>
                <td>${p.requestedFunds ? fmtUnits(p.requestedFunds) : "–"}</td>
                <td>${fmtUnits(p.yesVotes || "0")} / ${fmtUnits(p.noVotes || "0")}</td>
                <td>${p.milestonesReleased || 0}/3</td>
                <td><span class="badge ${p.status}">${p.status}</span></td>
                <td class="actions">
                    <button data-act="yes" data-id="${p.id}" ${canVote && signer ? "" : "disabled"}>Yes</button>
                    <button data-act="no" data-id="${p.id}" ${canVote && signer ? "" : "disabled"}>No</button>
                    <button data-act="exec" data-id="${p.id}" ${canExec && signer ? "" : "disabled"}>Execute</button>
                    <button data-act="timeout" data-id="${p.id}" class="danger" ${canTimeout && signer ? "" : "disabled"}>Timeout</button>
                </td>`;
            tbody.appendChild(tr);
        }
    } catch (err) {
        log("proposals load failed: " + errMsg(err));
    }
}

async function proposalAction(act, id) {
    const idBig = BigInt(id);
    if (act === "yes" || act === "no") {
        await sendWrite(`vote(${id}, ${act === "yes"})`, () => writeContract.vote(idBig, act === "yes"));
    } else if (act === "exec") {
        await sendWrite(`executeProposal(${id})`, () => writeContract.executeProposal(idBig));
    } else if (act === "timeout") {
        await sendWrite(`timeoutProposal(${id})`, () => writeContract.timeoutProposal(idBig));
    }
}

// ---------------------------------------------------------------------------
// Raw calldata card
// ---------------------------------------------------------------------------

function defaultArgFor(type) {
    if (type === "address") return "0x0000000000000000000000000000000000000000";
    if (type === "bool") return false;
    if (type === "string") return "";
    if (type.startsWith("bytes")) return "0x" + "00".repeat(Number(type.slice(5)) || 32);
    if (type.endsWith("[]")) return [];
    return "0"; // uint/int
}

function fillRawTemplate() {
    const name = $("rawFn").value;
    const frag = iface.getFunction(name);
    $("rawArgs").value = jsonSafe(frag.inputs.map((i) => defaultArgFor(i.type)));
}

async function rawEncode() {
    try {
        const args = JSON.parse($("rawArgs").value || "[]");
        const data = iface.encodeFunctionData($("rawFn").value, args);
        $("rawCalldata").value = data;
        $("rawDecoded").textContent = renderLayoutIfCreate(data);
        log(`encoded ${$("rawFn").value} → ${data.slice(0, 10)}…`);
    } catch (e) { log("encode failed: " + errMsg(e)); }
}

function renderLayoutIfCreate(data) {
    return data.toLowerCase().startsWith("0xf6d47661") ? renderLayout(data) : "";
}

async function rawDecode() {
    try {
        const out = await api("/api/decode/calldata", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ calldata: $("rawCalldata").value.trim() }),
        });
        $("rawDecoded").textContent = jsonSafe(out);
    } catch (e) { log("decode failed: " + errMsg(e)); }
}

async function rawSend() {
    const data = $("rawCalldata").value.trim();
    if (!ethers.isHexString(data)) { log("raw calldata must be hex"); return; }
    await sendWrite(`raw call ${data.slice(0, 10)}`, () => signer.sendTransaction({ to: daoAddress, data }));
}

// ---------------------------------------------------------------------------
// Read card
// ---------------------------------------------------------------------------

async function readCall() {
    const name = $("readFn").value;
    try {
        const args = JSON.parse($("readArgs").value || "[]");
        const result = await readContract(name, args);
        $("readResult").textContent = jsonSafe(Array.from(result));
    } catch (e) {
        $("readResult").textContent = errMsg(e);
    }
}

// ---------------------------------------------------------------------------
// Events + state banner
// ---------------------------------------------------------------------------

async function loadEvents() {
    try {
        const events = await api("/api/events?limit=60");
        const ul = $("eventsList");
        ul.innerHTML = "";
        for (const ev of events) {
            const li = document.createElement("li");
            const args = jsonSafe(ev.args).replace(/\s+/g, " ").slice(0, 200);
            li.innerHTML = `<span class="ev-name">${ev.name}</span>
                <span class="ev-meta">block ${ev.blockNumber ?? "?"} · tx ${shortAddr(ev.transactionHash)}</span><br>${args}`;
            ul.appendChild(li);
        }
        if (!events.length) ul.innerHTML = `<li class="note">No events indexed yet.</li>`;
    } catch (err) {
        log("events load failed: " + errMsg(err));
    }
}

async function loadState() {
    try {
        const st = await api("/api/state");
        const banner = $("banner");
        const msgs = [];
        banner.classList.remove("hidden", "error");
        if (st.bindings && st.bindings.redeployRequired) {
            msgs.push(`⚠ Deployed DAO binds OBS ${st.bindings.obsToken} / verifier ${st.bindings.pqcVerifier}. ` +
                `Expected OBS ${config.obsTokenAddress} / verifier ${config.pqcVerifierAddress}. ` +
                `Constants are immutable: redeploy via deploy.js, then set the new DAO address here.`);
        }
        if (st.indexer.mode === "offline" || st.indexer.mode === "error") {
            banner.classList.add("error");
            msgs.push(`Backend indexer ${st.indexer.mode}: ${st.indexer.lastError || "RPC unreachable"}. Statuses may be stale; retrying automatically.`);
        }
        if (daoAddress.toLowerCase() !== st.daoAddress.toLowerCase()) {
            msgs.push(`UI override active: calls target ${daoAddress}, backend indexes ${st.daoAddress}.`);
        }
        if (msgs.length) banner.innerHTML = msgs.join("<br>");
        else banner.classList.add("hidden");
    } catch (err) {
        $("banner").classList.remove("hidden");
        $("banner").classList.add("error");
        $("banner").textContent = "Backend unreachable: " + errMsg(err);
    }
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

function populateSelectors() {
    const fns = abi.filter((e) => e.type === "function");
    const readFns = fns.filter((f) => f.stateMutability === "view" || f.stateMutability === "pure");
    const writeFns = fns.filter((f) => f.stateMutability !== "view" && f.stateMutability !== "pure");
    const fill = (sel, list, preferred) => {
        sel.innerHTML = "";
        for (const f of list) {
            const opt = document.createElement("option");
            opt.value = f.name;
            opt.textContent = `${f.name}(${f.inputs.map((i) => i.type).join(",")})`;
            sel.appendChild(opt);
        }
        if (preferred && list.some((f) => f.name === preferred)) sel.value = preferred;
    };
    fill($("rawFn"), writeFns, "createProposal");
    fill($("readFn"), readFns, "getVotingWeight");
    fillRawTemplate();
    $("readArgs").value = "[]";
}

async function init() {
    config = await api("/api/config");
    abi = await api("/api/abi");
    iface = new ethers.Interface(abi);

    const override = localStorage.getItem("arizona.daoAddress");
    daoAddress = override && ethers.isAddress(override) ? ethers.getAddress(override) : config.daoAddress;
    $("daoAddress").value = daoAddress;

    populateSelectors();
    $("pHash").value = ethers.hexlify(ethers.randomBytes(32));

    // Wire events.
    $("connectBtn").onclick = connectWallet;
    $("applyDao").onclick = () => {
        const v = $("daoAddress").value.trim();
        if (!ethers.isAddress(v)) { log("invalid DAO address"); return; }
        localStorage.setItem("arizona.daoAddress", ethers.getAddress(v));
        location.reload();
    };
    $("joinBtn").onclick = () => sendWrite("joinDAO", () => writeContract.joinDAO()).catch(() => {});
    $("claimBtn").onclick = () => sendWrite("issueMonthlyLp (0x883587d3)", () => writeContract.issueMonthlyLp()).catch(() => {});
    $("refreshWeightBtn").onclick = loadMembership;
    $("grantBtn").onclick = async () => {
        try {
            const acct = ethers.getAddress($("grantAccount").value.trim());
            const month = BigInt($("grantMonth").value.trim() || String(currentMonth));
            const amount = ethers.parseUnits($("grantAmount").value.trim() || "100", 18);
            await sendWrite("setMonthlyLpBalance (0x5aec71e3)", () => writeContract.setMonthlyLpBalance(acct, month, amount));
        } catch (e) { log("grant: " + errMsg(e)); }
    };
    $("randHash").onclick = () => { $("pHash").value = ethers.hexlify(ethers.randomBytes(32)); updateRawBox(); };
    $("rawMode").onchange = () => {
        $("rawBox").classList.toggle("hidden", !$("rawMode").checked);
        updateRawBox();
    };
    for (const id of ["pDescription", "pFunds", "pRecipient", "pHash", "pMandate"]) {
        $(id).addEventListener("input", updateRawBox);
    }
    $("createBtn").onclick = () => createProposal().catch(() => {});
    $("refreshProposals").onclick = async () => { await refreshBackend(); await Promise.all([loadProposals(), loadEvents(), loadState()]); };
    $("proposalsTable").onclick = (e) => {
        const btn = e.target.closest("button[data-act]");
        if (btn && !btn.disabled) proposalAction(btn.dataset.act, btn.dataset.id).catch(() => {});
    };
    $("rawFn").onchange = fillRawTemplate;
    $("rawEncode").onclick = rawEncode;
    $("rawDecode").onclick = rawDecode;
    $("rawSend").onclick = () => rawSend().catch(() => {});
    $("readBtn").onclick = readCall;

    if (window.ethereum) {
        window.ethereum.on?.("accountsChanged", () => location.reload());
        window.ethereum.on?.("chainChanged", () => location.reload());
    }

    await Promise.all([loadState(), loadProposals(), loadEvents(), loadMembership()]);
    setInterval(() => { loadProposals(); loadEvents(); loadState(); }, 10000);
    setInterval(loadMembership, 30000);
    log(`console ready — DAO ${daoAddress}, ABI ${abi.length} entries (createProposal 0xf6d47661 present)`);
}

init().catch((err) => {
    log("init failed: " + errMsg(err));
    $("banner").classList.remove("hidden");
    $("banner").classList.add("error");
    $("banner").textContent = "Console init failed: " + errMsg(err) + " — is the backend running (npm run console)?";
});
