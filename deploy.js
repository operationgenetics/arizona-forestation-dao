const { ethers } = require("ethers");
const { EthereumProvider } = require("@walletconnect/ethereum-provider");
const QRCode = require("qrcode-terminal");
const fs = require("fs");
const path = require("path");

// Artifacts for the DAO and every linked PQC library it depends on.
// Deploy order (dependency-first):
//   Sponge, Sponge4 -> MLDSA65
//   MLDSA65, Ed25519 -> ArizonaForestationDAO
const ARTIFACTS = {
    Sponge: "out/Sponge.sol/Sponge.json",
    Sponge4: "out/Sponge4.sol/Sponge4.json",
    MLDSA65: "out/MLDSA65.sol/MLDSA65.json",
    Ed25519: "out/Ed25519.sol/Ed25519.json",
    ArizonaForestationDAO: "out/ArizonaForestationDAO.sol/ArizonaForestationDAO.json",
};

function loadArtifact(relativePath) {
    const fullPath = path.join(__dirname, relativePath);
    if (!fs.existsSync(fullPath)) {
        console.error(`Error: Contract artifact not found at ${relativePath}. Please run 'forge build' first.`);
        process.exit(1);
    }
    return JSON.parse(fs.readFileSync(fullPath, "utf8"));
}

// Solidity placeholder for an unlinked library: __$<keccak256(fqName)[0..34 hex]>$__
function placeholderFor(fullyQualifiedName) {
    const hash = ethers.keccak256(ethers.toUtf8Bytes(fullyQualifiedName)).slice(2, 36);
    return `__$${hash}$__`;
}

function linkBytecode(bytecode, links) {
    let out = bytecode;
    for (const { fqName, address } of links) {
        out = out.split(placeholderFor(fqName)).join(address.slice(2).toLowerCase());
    }
    if (out.includes("__$")) {
        throw new Error("Unlinked library placeholder remains in bytecode");
    }
    return out;
}

async function deployContract(signer, name, links = []) {
    const artifact = loadArtifact(ARTIFACTS[name]);
    const bytecode = linkBytecode(artifact.bytecode.object, links);
    const factory = new ethers.ContractFactory(artifact.abi, bytecode, signer);

    console.log(`\nDeploying ${name}...`);
    const contract = await factory.deploy();
    console.log(`${name} transaction hash: ${contract.deploymentTransaction().hash}`);
    console.log(`Waiting for ${name} block confirmation on Arbitrum One...`);
    await contract.waitForDeployment();

    const address = await contract.getAddress();
    console.log(`${name} deployed at: ${address}`);
    return address;
}

// Already-deployed, stateless PQC libraries can be reused to save gas and
// wallet approvals: set <NAME>_ADDRESS in the environment.
const REUSED_LIBRARIES = {
    Sponge: process.env.SPONGE_ADDRESS,
    Sponge4: process.env.SPONGE4_ADDRESS,
    MLDSA65: process.env.MLDSA65_ADDRESS,
    Ed25519: process.env.ED25519_ADDRESS,
};

async function deployOrReuse(signer, name, links = []) {
    const existing = REUSED_LIBRARIES[name];
    if (existing) {
        if (!ethers.isAddress(existing)) {
            throw new Error(`Invalid ${name.toUpperCase()}_ADDRESS: ${existing}`);
        }
        const address = ethers.getAddress(existing);
        const code = await signer.provider.getCode(address);
        if (code === "0x") {
            throw new Error(`No contract code at ${name} address ${address} (${name.toUpperCase()}_ADDRESS).`);
        }
        console.log(`\nReusing ${name} at ${address} (already deployed, no gas spent)`);
        return address;
    }
    return deployContract(signer, name, links);
}

async function deployAll(signer) {
    // The DAO inlines an entire post-quantum crypto stack, which exceeds the
    // 24KB EVM contract limit. The PQC code is therefore deployed as linked
    // library contracts first, and the DAO is linked against them.
    console.log("\nDeploying PQC libraries (required for the 24KB contract limit)...");

    const sponge = await deployOrReuse(signer, "Sponge");
    const sponge4 = await deployOrReuse(signer, "Sponge4");

    const mldsa65 = await deployOrReuse(signer, "MLDSA65", [
        { fqName: "contracts/pqc/crypto/Sponge.sol:Sponge", address: sponge },
        { fqName: "contracts/pqc/crypto/Sponge4.sol:Sponge4", address: sponge4 },
    ]);

    const ed25519 = await deployOrReuse(signer, "Ed25519");

    console.log("\nDeploying ArizonaForestationDAO...");
    const dao = await deployContract(signer, "ArizonaForestationDAO", [
        { fqName: "contracts/pqc/mldsa/MLDSA65.sol:MLDSA65", address: mldsa65 },
        { fqName: "contracts/pqc/ed25519/Ed25519.sol:Ed25519", address: ed25519 },
    ]);

    return { dao, sponge, sponge4, mldsa65, ed25519 };
}

async function main() {
    console.log("============================================");
    console.log("Arizona Forestation DAO - Arbitrum One Deploy");
    console.log("============================================");
    console.log("");
    console.log("Initializing WalletConnect session for Arbitrum One (Chain ID: 42161)...");

    const wcProvider = await EthereumProvider.init({
        projectId: "3a8170812b534d0ff9d794f19a901d64",
        chains: [42161],
        rpcMap: { 42161: "https://arb1.arbitrum.io/rpc" },
        metadata: {
            name: "Arizona Forestation DAO Deployment",
            description: "Off-Grid PQC DAO Deployment on Arbitrum One",
            url: "https://obscura.network",
            icons: ["https://avatars.githubusercontent.com/u/37784886"]
        },
        showQrModal: false
    });

    wcProvider.on("display_uri", (uri) => {
        console.log("\n==================================================================");
        console.log("SCAN THIS QR CODE IN METAMASK MOBILE (Arbitrum One / Chain ID 42161)");
        console.log("==================================================================\n");
        QRCode.generate(uri, { small: true }, (qr) => {
            console.log(qr);
        });
        console.log("\nDirect WalletConnect URI Link:\n" + uri + "\n");
    });

    console.log("Connecting to WalletConnect relay network...");
    await wcProvider.connect();
    console.log("WalletConnect session established.");

    // Request accounts
    console.log("\nRequesting MetaMask account approval...");
    console.log("IMPORTANT: Make sure MetaMask is on ARBITRUM ONE (Chain ID 42161) before approving.");
    let addrs;
    try {
        addrs = await wcProvider.enable();
        console.log("Accounts:", addrs);
    } catch (e) {
        console.error("enable() failed:", e.message);
        console.error("Ensure MetaMask is on Arbitrum One (42161) and approve the connection.");
        await wcProvider.disconnect();
        process.exit(1);
    }

    // Verify chain and get signer
    console.log("\nVerifying chain is Arbitrum One (42161)...");
    let signer, deployerAddress, chainId;
    try {
        const provider = new ethers.BrowserProvider(wcProvider, 42161);
        signer = await provider.getSigner();
        deployerAddress = await signer.getAddress();
        const network = await provider.getNetwork();
        chainId = Number(network.chainId);
        console.log("Deployer address:", deployerAddress);
        console.log("Chain ID detected:", chainId, "(expected: 42161)");

        if (chainId !== 42161) {
            console.error("FATAL: MetaMask is on chain", chainId, ", not Arbitrum One (42161).");
            console.error("Switch MetaMask to Arbitrum One (RPC https://arb1.arbitrum.io/rpc, Chain ID 42161), then rerun node deploy.js.");
            await wcProvider.disconnect();
            process.exit(1);
        }
        console.log("Confirmed: On Arbitrum One (42161).");
    } catch (e) {
        console.error("Could not verify chain or get signer:", e.message);
        console.error("Ensure MetaMask is on Arbitrum One (42161) before scanning.");
        await wcProvider.disconnect();
        process.exit(1);
    }

    // Hardcoded deployment parameters (no user input needed)
    const reusedCount = Object.values(REUSED_LIBRARIES).filter(Boolean).length;
    const txCount = 1 + (4 - reusedCount);

    console.log("\nDeploying ArizonaForestationDAO to Arbitrum One...");
    console.log("No constructor arguments: the DAO uses hardcoded constants.");
    console.log(`This deployment sends ${txCount} transaction(s) (${4 - reusedCount} PQC librar${4 - reusedCount === 1 ? "y" : "ies"} + the DAO; ${reusedCount} reused).`);
    console.log("Approve each one in MetaMask (gas paid in Arbitrum One ETH)...");

    const { dao, sponge, sponge4, mldsa65, ed25519 } = await deployAll(signer);

    console.log("\n============================================");
    console.log("Deployment Successful on Arbitrum One!");
    console.log("ArizonaForestationDAO Address:", dao);
    console.log("============================================\n");
    console.log("Linked PQC libraries:");
    console.log("  Sponge:               " + sponge);
    console.log("  Sponge4:              " + sponge4);
    console.log("  MLDSA65:              " + mldsa65);
    console.log("  Ed25519:              " + ed25519);
    console.log("\nHardcoded in contract:");
    console.log("  OBS token:           0x57f77AeD5605Be539C055A56fB267D38d794Ec4A");
    console.log("  PQC verifier:        0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588");
    console.log("  Update/admin wallet: 0xaF570ce3b32D765b1236635B0f541a7487A1fB8e");
    console.log("");
    console.log("Next steps:");
    console.log("  1. setupRoomieRobotAndLock(relayer, mlDsaPk, ed25519Pk) right away if hardware is ready.");
    console.log("  2. Re-run setupRoomieRobotAndLock when the Roomie robot / MCU arrives.");
    console.log("  3. revokeRelayerPermissionAndLock() to make the relayer config permanently immutable.");
    console.log("");

    await wcProvider.disconnect();
    process.exit(0);
}

if (require.main === module) {
    main().catch((error) => {
        console.error("Deployment failed:", error);
        process.exit(1);
    });
}

module.exports = { main, deployAll, deployContract, linkBytecode, placeholderFor, ARTIFACTS };
