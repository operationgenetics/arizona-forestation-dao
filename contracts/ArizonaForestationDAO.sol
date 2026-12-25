// SPDX-License-Identifier: MIT
// Arizona Forestation DAO - LP Token System, Bonding Curve, Hybrid PQC Security and Robot Control

pragma solidity ^0.8.24;

import "./ObscuraPQC.sol";

/// @dev Minimal interface for the OBS governance token (ERC-20 style)
interface IObsToken {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @dev Minimal interface for the external PQC verifier contract
interface IPQCVerifier {
    function verify(address signer, bytes calldata message, bytes calldata signature) external view returns (bool);
}

/// @title ArizonaForestationDAO
/// @notice DAO with LP token system for membership, voting, and proposals
/// @dev
/// - Members join via joinDAO()
/// - 100 LP issued monthly to all members (expires at epoch end, not carried forward)
/// - 50 LP required to create proposal
/// - 100 LP required for quorum
/// - Voting weight based on LP holdings per month
/// - Bonding curve (5B DAI) must be reached before robots may spend
/// - Hybrid PQC security: PQ signatures are verified via the PQC verifier contract
contract ArizonaForestationDAO {
    // ===== Immutable constants (spec) =====
    address public constant OBS_TOKEN = 0x57f77AeD5605Be539C055A56fB267D38d794Ec4A;
    address public constant PQC_VERIFIER = 0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588;
    address public constant ROBOT_ADMIN = 0xaF570ce3b32D765b1236635B0f541a7487A1fB8e;

    // ===== Numeric constants =====
    uint256 public constant DAYS_PER_MONTH = 30;
    uint256 public constant SECONDS_PER_DAY = 86400;
    uint256 public constant EPOCH_DURATION = DAYS_PER_MONTH * SECONDS_PER_DAY;
    uint256 public constant BONDING_CURVE_THRESHOLD_DAI = 5_000_000_000 * 1e18;
    uint256 public constant LP_MONTHLY_AMOUNT = 100;
    uint256 public constant PROPOSAL_COST_LP = 50;
    uint256 public constant QUORUM_THRESHOLD_LP = 100;
    uint256 public constant BIMONTHLY_INTERVAL = 60 days;
    uint256 public constant MAX_BIMONTHLY_BPS = 1000;

    // ===== Member tracking =====
    mapping(address => bool) public isMember;
    uint256 public memberCount;
    address[] private memberList;

    // LP balances - monthlyLpBalances[member][month] = LP balance for that member in that month
    mapping(address => mapping(uint256 => uint256)) public monthlyLpBalances;

    // Tracking if member claimed LP for current month
    mapping(address => mapping(uint256 => bool)) public monthlyClaimed;

    // Proposal tracking
    uint256 public proposalCount;
    mapping(uint256 => bool) public proposalExists;

    // Permanently immutable flag (set by revokeAndUpdatePermissions)
    bool public isImmutable;

    // ===== Robot setup =====
    address public roomieRobot;
    mapping(address => bool) public isRoomieRobot;
    // Hybrid PQC MCU public keys
    bytes public roomiePqcKey;
    bytes public daoPqcPublicKey;

    // ===== Robot authorization (throttling) =====
    struct RobotAuthorization {
        bool active;
        uint256 lastAuthTimestamp;
        uint256 budget;
        uint256 spent;
    }
    mapping(address => RobotAuthorization) public robotAuthorizations;
    mapping(address => mapping(address => bool)) public robotAuthorizedProjects;

    // ===== Vault (DAI bonding curve + OBS holdings) =====
    uint256 public daiVaultBalance;
    uint256 public lastAuthorizationTime;
    uint256 public periodSpent;
    uint256 public periodStart;

    // ===== Events =====
    // Event: MemberJoined(address indexed member)
    event MemberJoined(address indexed member);

    // Event: LPIssued(address indexed member, uint256 month, uint256 amount)
    event LPIssued(address indexed member, uint256 month, uint256 amount);

    // Event: LPClaimed(address indexed member, uint256 month)
    event LPClaimed(address indexed member, uint256 month);

    // Event: ProposalCreated(uint256 proposalId, address creator, uint256 lpCost)
    event ProposalCreated(uint256 proposalId, address creator, uint256 lpCost);

    // Event: VoteCast(uint256 proposalId, address voter, uint256 votingWeight, bool support)
    event VoteCast(uint256 proposalId, address voter, uint256 votingWeight, bool support);

    // Event: QuorumMet(uint256 proposalId)
    event QuorumMet(uint256 proposalId);

    // Event: ProposalExecuted(uint256 proposalId)
    event ProposalExecuted(uint256 proposalId);

    // Event: RoomieRobotSetup(address indexed robot)
    event RoomieRobotSetup(address indexed robot);

    // Event: RoomiePqcKeyUpdated(bytes)
    event RoomiePqcKeyUpdated(bytes newKey);

    // Event: DaoPqcPublicKeyUpdated(bytes)
    event DaoPqcPublicKeyUpdated(bytes newKey);

    // Event: RobotAuthorized(address indexed robot, uint256 budget)
    event RobotAuthorized(address indexed robot, uint256 budget);

    // Event: RobotProjectAuthorized(address indexed robot, address indexed project)
    event RobotProjectAuthorized(address indexed robot, address indexed project);

    // Event: RobotSpendRecorded(address indexed robot, address indexed project, uint256 amount)
    event RobotSpendRecorded(address indexed robot, address indexed project, uint256 amount);

    // Event: VaultDeposit(address indexed from, uint256 amount)
    event VaultDeposit(address indexed from, uint256 amount);

    // Event: VaultWithdraw(address indexed to, uint256 amount)
    event VaultWithdraw(address indexed to, uint256 amount);

    // Event: ContractImmutable()
    event ContractImmutable();

    /// @notice Returns the current epoch (30-day period) based on block timestamp
    /// @dev Returns (block.timestamp / 30 days), creating 30-day periods
    function _getCurrentMonth() internal view returns (uint256) {
        return block.timestamp / EPOCH_DURATION;
    }

    /// @notice Returns true if the bonding curve has been reached (5B DAI)
    function isBondingCurveUnlocked() external view returns (bool) {
        return daiVaultBalance >= BONDING_CURVE_THRESHOLD_DAI;
    }

    /// @notice Spec-named alias: bonding curve unlock based on 5B DAI
    function fundsUnlocked() public view returns (bool) {
        return daiVaultBalance >= BONDING_CURVE_THRESHOLD_DAI;
    }

    /// @dev Internal check: reverts unless the bonding curve is reached
    function _requireBondingCurveUnlocked() internal view {
        require(daiVaultBalance >= BONDING_CURVE_THRESHOLD_DAI, "Bonding curve not reached");
    }

    /// @dev Reads the OBS token balance of an address without requiring the target to be a contract
    function _safeObsBalance(address account) internal view returns (uint256) {
        (bool success, bytes memory data) = address(IObsToken(OBS_TOKEN)).staticcall(
            abi.encodeWithSignature("balanceOf", account)
        );
        if (!success || data.length < 32) {
            return 0;
        }
        return abi.decode(data, (uint256));
    }

    /// @notice Total funds held in the DAO vault (OBS token balance plus native balance)
    function getVaultFunds() public view returns (uint256) {
        return _safeObsBalance(address(this)) + address(this).balance;
    }

    /// @notice OBS token balance held by the vault
    function getVaultTokenBalance() external view returns (uint256) {
        return _safeObsBalance(address(this));
    }

    // ===== Membership / LP system =====

    /// @notice Allows any address to join the DAO
    /// @dev Sets isMember[msg.sender] = true, increments memberCount
    /// Emits MemberJoined event
    function joinDAO() external {
        require(!isImmutable, "Contract is immutable");
        require(!isMember[msg.sender], "Already a member");
        isMember[msg.sender] = true;
        memberCount++;
        memberList.push(msg.sender);
        emit MemberJoined(msg.sender);
    }

    /// @notice Issues 100 LP to ALL members for the current month
    /// @dev Loops through all members and issues 100 LP for the current month
    function issueMonthlyLp() external {
        require(!isImmutable, "Contract is immutable");
        uint256 currentMonth = _getCurrentMonth();

        for (uint256 i = 0; i < memberList.length; i++) {
            address member = memberList[i];
            if (monthlyLpBalances[member][currentMonth] == 0) {
                monthlyLpBalances[member][currentMonth] = LP_MONTHLY_AMOUNT;
                monthlyClaimed[member][currentMonth] = true;
                emit LPIssued(member, currentMonth, LP_MONTHLY_AMOUNT);
            }
        }
    }

    /// @notice Members claim their 100 LP for the current month
    /// @dev Members can call this to claim their monthly LP
    /// Only one claim per month per member (tracked by monthlyClaimed)
    /// LP expires at epoch end if unused (not carried forward)
    function claimMonthlyLP() external {
        require(!isImmutable, "Contract is immutable");
        address member = msg.sender;
        require(isMember[member], "Not a member");
        uint256 currentMonth = _getCurrentMonth();

        // Check if already claimed for this month
        require(!monthlyClaimed[member][currentMonth], "Already claimed this month");

        // Issue 100 LP for this month
        monthlyLpBalances[member][currentMonth] = LP_MONTHLY_AMOUNT;
        monthlyClaimed[member][currentMonth] = true;

        emit LPIssued(member, currentMonth, LP_MONTHLY_AMOUNT);
        emit LPClaimed(member, currentMonth);
    }

    /// @notice Returns LP voting weight for a given address and month
    /// @param member The address to check voting weight for
    /// @param monthId The month ID to get weight for
    /// The voting weight (LP balance) for that member in that month
    function getVotingWeight(address member, uint256 monthId) external view returns (uint256) {
        require(isMember[member], "Not a member");
        return monthlyLpBalances[member][monthId];
    }

    /// @notice Returns the current voting weight (LP, 1:1 with LP) for a member
    function getVotingWeight(address member) external view returns (uint256) {
        require(isMember[member], "Not a member");
        return monthlyLpBalances[member][_getCurrentMonth()];
    }

    /// @notice Creates a new proposal, requires PROPOSAL_COST_LP (50 LP) from creator
    /// @param lpAmount LP amount being staked (must be >= PROPOSAL_COST_LP)
    function createProposal(string memory, uint256 lpAmount) external {
        require(!isImmutable, "Contract is immutable");
        require(isMember[msg.sender], "Not a member");
        require(lpAmount >= PROPOSAL_COST_LP, "Insufficient LP for proposal cost");
        uint256 currentMonth = _getCurrentMonth();
        // The proposer must have at least PROPOSAL_COST_LP LP available
        require(monthlyLpBalances[msg.sender][currentMonth] >= PROPOSAL_COST_LP, "Insufficient LP for proposal cost");

        // Burn the LP cost from creator's balance
        monthlyLpBalances[msg.sender][currentMonth] -= PROPOSAL_COST_LP;

        proposalCount++;
        uint256 proposalId = proposalCount;
        proposalExists[proposalId] = true;

        // Emit event
        emit ProposalCreated(proposalId, msg.sender, PROPOSAL_COST_LP);
    }

    /// @notice Casts a vote on a proposal
    /// @param proposalId The ID of the proposal to vote on
    /// @param support True for yes/for, false against/against
    /// @dev Uses 1:1 LP ratio - each LP = 1 vote
    function vote(uint256 proposalId, bool support) external {
        require(!isImmutable, "Contract is immutable");
        require(isMember[msg.sender], "Not a member");
        require(proposalExists[proposalId], "Proposal does not exist");

        // Get voting weight for current month
        uint256 currentMonth = _getCurrentMonth();
        uint256 votingWeight = monthlyLpBalances[msg.sender][currentMonth];

        // Record the vote with voting weight
        // In a full implementation, this would track for/against counts
        emit VoteCast(proposalId, msg.sender, votingWeight, support);
    }

    /// @notice Returns the total active LP supply (sum of all members' current month LP)
    function getTotalActiveLpSupply() external view returns (uint256) {
        uint256 total = 0;
        uint256 currentMonth = _getCurrentMonth();
        for (uint256 i = 0; i < memberList.length; i++) {
            total += monthlyLpBalances[memberList[i]][currentMonth];
        }
        return total;
    }

    /// @notice Returns the number of members in the DAO
    function getMemberCount() external view returns (uint256) {
        return memberCount;
    }

    /// @notice Checks if an address is a member
    function isMemberAddress(address member) external view returns (bool) {
        return isMember[member];
    }

    // ===== Vault (receive/hold OBS token) =====

    /// @notice Accepts plain ETH transfers to the vault
    receive() external payable {}

    /// @notice Allows the caller to deposit OBS tokens into the DAO vault
    /// @param amount The amount of OBS tokens to deposit
    function vaultDeposit(uint256 amount) external {
        require(IObsToken(OBS_TOKEN).transferFrom(msg.sender, address(this), amount), "Transfer failed");
        emit VaultDeposit(msg.sender, amount);
    }

    /// @notice Deposit OBS tokens to vault (spec alias)
    function depositOBS(uint256 amount) external {
        require(amount > 0, "Amount=0");
        require(IObsToken(OBS_TOKEN).transferFrom(msg.sender, address(this), amount), "Transfer failed");
        emit VaultDeposit(msg.sender, amount);
    }

    /// @notice Deposit DAI toward the bonding curve (5B DAI unlock)
    /// @param amount Amount of DAI (18 decimals)
    /// @param daiToken DAI token address
    function depositDAI(uint256 amount, address daiToken) external {
        require(amount > 0, "Amount=0");
        require(IObsToken(daiToken).transferFrom(msg.sender, address(this), amount), "DAI transfer failed");
        daiVaultBalance += amount;
        emit VaultDeposit(msg.sender, amount);
    }

    /// @notice Withdraws OBS tokens from the vault to a recipient (robot-authorized, unlock-gated)
    /// @param amount The amount of OBS tokens to withdraw
    /// @param to The recipient address
    function vaultWithdraw(uint256 amount, address to) external {
        require(msg.sender == roomieRobot || msg.sender == ROBOT_ADMIN, "Not authorized");
        require(!isImmutable || msg.sender == roomieRobot, "Immutable: robot only");
        _requireBondingCurveUnlocked();
        require(amount <= _safeObsBalance(address(this)), "Insufficient vault OBS balance");
        require(IObsToken(OBS_TOKEN).transfer(to, amount), "Transfer failed");
        emit VaultWithdraw(to, amount);
    }

    // ===== Robot setup =====

    /// @notice Sets up (and locks) the roomie robot. Callable immediately after deploy by ROBOT_ADMIN.
    /// @param robot The robot address
    /// @param pqcPublicKey The robot MCU PQC public key (bytes) - only public key stored on-chain
    function setupRoomieRobotAndLock(address robot, bytes calldata pqcPublicKey) external {
        require(msg.sender == ROBOT_ADMIN, "Not robot admin");
        require(!isImmutable, "Contract is immutable");
        require(robot != address(0), "Invalid robot address");
        roomieRobot = robot;
        isRoomieRobot[robot] = true;
        roomiePqcKey = pqcPublicKey;
        daoPqcPublicKey = pqcPublicKey;
        emit RoomieRobotSetup(robot);
        emit RoomiePqcKeyUpdated(pqcPublicKey);
    }

    /// @notice Updates the roomie's hybrid PQC MCU public key. Only ROBOT_ADMIN.
    /// @param newKey The new PQC MCU public key
    function updateRoomiePqcKey(bytes memory newKey) external {
        require(msg.sender == ROBOT_ADMIN, "Not robot admin");
        require(!isImmutable, "Contract is immutable");
        roomiePqcKey = newKey;
        emit RoomiePqcKeyUpdated(newKey);
    }

    /// @notice Updates the DAO's PQC public key. Only ROBOT_ADMIN.
    /// @param newKey The new PQC public key
    function updateDaoPqcPublicKey(bytes memory newKey) external {
        require(msg.sender == ROBOT_ADMIN, "Not robot admin");
        require(!isImmutable, "Contract is immutable");
        daoPqcPublicKey = newKey;
        emit DaoPqcPublicKeyUpdated(newKey);
    }

    /// @notice Permanently revokes all update paths, making the contract immutable. ROBOT_ADMIN only.
    function revokeAndUpdatePermissions() external {
        require(msg.sender == ROBOT_ADMIN, "Not robot admin");
        require(!isImmutable, "Already immutable");
        isImmutable = true;
        emit ContractImmutable();
    }

    // ===== Robot authorization (1 per 60 days, max 10% of vault per period) =====

    /// @notice Authorizes a robot to spend (once per BIMONTHLY_INTERVAL, capped at MAX_BIMONTHLY_BPS of vault)
    /// @param robot The robot address
    function authorizeRobotSpending(address robot) external {
        require(msg.sender == ROBOT_ADMIN || msg.sender == roomieRobot, "Not authorized");
        require(!isImmutable, "Contract is immutable");
        require(isRoomieRobot[robot], "Not a roomie robot");

        RobotAuthorization storage ra = robotAuthorizations[robot];
        if (ra.active) {
            require(block.timestamp - ra.lastAuthTimestamp >= BIMONTHLY_INTERVAL, "Robot authorization rate limit");
        }

        uint256 vaultFunds = getVaultFunds();
        uint256 cap = (vaultFunds * MAX_BIMONTHLY_BPS) / 10000;
        require(cap > 0, "Vault insufficient for robot authorization");

        ra.active = true;
        ra.lastAuthTimestamp = block.timestamp;
        ra.budget = cap;
        ra.spent = 0;

        emit RobotAuthorized(robot, cap);
    }

    /// @notice Authorizes a robot to spend on a given project/milestone
    /// @param robot The robot address
    /// @param project The project/milestone address
    function authorizeProjectSpending(address robot, address project) external {
        require(msg.sender == ROBOT_ADMIN || msg.sender == robot, "Not authorized");
        require(!isImmutable, "Contract is immutable");
        require(robotAuthorizations[robot].active, "Robot not authorized");
        robotAuthorizedProjects[robot][project] = true;
        emit RobotProjectAuthorized(robot, project);
    }

    /// @notice Records a spend by a robot on an authorized project/milestone.
    /// @dev Hybrid PQC: requires msg.sender (ECDSA) AND PQC proof checked against on-chain stored public key.
    ///      Spending is gated on bonding curve unlock (5B DAI) and 10%/60-day budget.
    /// @param robot The robot address
    /// @param project The project/milestone address
    /// @param amount The spend amount
    /// @param pqcSignature PQC signature over the spend digest
    function recordRobotSpend(address robot, address project, uint256 amount, bytes calldata pqcSignature) external {
        require(msg.sender == robot, "Only robot (ECDSA)");
        require(!isImmutable, "Contract is immutable");
        require(isRoomieRobot[robot], "Not a roomie robot");
        require(robotAuthorizedProjects[robot][project], "Project not authorized for robot");
        _requireBondingCurveUnlocked();

        RobotAuthorization storage ra = robotAuthorizations[robot];
        require(ra.active, "Robot not authorized");
        require(ra.spent + amount <= ra.budget, "Spend exceeds authorization budget");
        require(amount <= (_safeObsBalance(address(this)) * MAX_BIMONTHLY_BPS) / 10000, "Exceeds 10% cap");

        bytes32 digest = keccak256(
            abi.encode(address(this), block.chainid, robot, project, amount, daoPqcPublicKey)
        );
        require(_verifyRobotPqc(digest, pqcSignature), "PQC verification failed");

        ra.spent += amount;
        emit RobotSpendRecorded(robot, project, amount);
    }

    // ===== Hybrid PQC security =====

    /// @dev Verifies a PQC proof against the on-chain stored public key (public key only; biometrics never on-chain).
    ///      Tries external PqcHotsVerifier staticcall first, then native on-chain WOTS+ (ObscuraPQC) fallback.
    function _verifyRobotPqc(bytes32 digest, bytes calldata pqcSignature) internal view returns (bool) {
        if (daoPqcPublicKey.length == 0) return false;
        bytes32 pkHash = keccak256(daoPqcPublicKey);

        // (a) External verifier: (digest, signature, stored public key bytes)
        (bool ok, bytes memory ret) = PQC_VERIFIER.staticcall(
            abi.encodeWithSignature("verify(bytes32,bytes,bytes)", digest, pqcSignature, daoPqcPublicKey)
        );
        if (ok && ret.length >= 32 && abi.decode(ret, (bool))) return true;
        // (a2) External verifier: (digest, signature, key hash)
        (ok, ret) = PQC_VERIFIER.staticcall(
            abi.encodeWithSignature("verify(bytes32,bytes,bytes32)", digest, pqcSignature, pkHash)
        );
        if (ok && ret.length >= 32 && abi.decode(ret, (bool))) return true;

        // (b) On-chain native WOTS+ verification fallback (no insecure hash-commitment fallback).
        if (pqcSignature.length == 67 * 32 + 32) {
            (bytes32[67] memory sig, bytes32 seed) = abi.decode(pqcSignature, (bytes32[67], bytes32));
            return ObscuraPQC.verify(digest, sig, seed, pkHash);
        }
        if (pqcSignature.length == 67 * 32) {
            bytes32[67] memory sig = abi.decode(pqcSignature, (bytes32[67]));
            bytes32 seed = keccak256(abi.encode(address(this), block.chainid, roomieRobot));
            return ObscuraPQC.verify(digest, sig, seed, pkHash);
        }
        return false;
    }

    /// @dev Legacy verifier path (address-based) kept for compatibility.
    function _verifyPQ(address signer, bytes calldata message, bytes calldata signature) internal view returns (bool) {
        return IPQCVerifier(PQC_VERIFIER).verify(signer, message, signature);
    }

    /// @notice Verifies a PQ signature for a signer.
    /// @dev Requires msg.sender authentication (msg.sender == signer) in addition to the PQ signature verification.
    /// @param signer The expected signer
    /// @param message The signed message
    /// @param signature The PQ signature
    function verifyPQ(address signer, bytes calldata message, bytes calldata signature) external view {
        require(msg.sender == signer, "Not authorized");
        require(_verifyPQ(signer, message, signature), "Invalid PQ signature");
    }

    /// @notice Robot spend with hybrid PQC: requires msg.sender == roomieRobot (ECDSA) AND PQC proof checked against on-chain stored public key.
    /// @dev 1 authorization per 60 days, max 10% of vault per period. Gated on 5B DAI bonding curve unlock.
    function authorizeBimonthlySpend(
        address to,
        uint256 amount,
        string calldata milestone,
        uint256 nonce,
        bytes calldata pqcSignature
    ) external {
        require(msg.sender == roomieRobot, "Only robot");
        require(fundsUnlocked(), "Bonding curve not unlocked (5B DAI)");
        require(to != address(0) && amount > 0, "Bad params");
        require(bytes(milestone).length > 0, "Milestone required");

        if (periodStart == 0 || block.timestamp >= periodStart + BIMONTHLY_INTERVAL) {
            periodStart = block.timestamp;
            periodSpent = 0;
        }
        require(periodSpent == 0, "Already authorized this period");

        uint256 maxSpend = (_safeObsBalance(address(this)) * MAX_BIMONTHLY_BPS) / 10000;
        require(amount <= maxSpend && amount <= _safeObsBalance(address(this)), "Exceeds cap/balance");

        bytes32 digest = keccak256(
            abi.encode(address(this), block.chainid, to, amount, keccak256(bytes(milestone)), nonce, daoPqcPublicKey)
        );
        require(_verifyRobotPqc(digest, pqcSignature), "PQC verification failed");

        lastAuthorizationTime = block.timestamp;
        periodSpent += amount;
        require(IObsToken(OBS_TOKEN).transfer(to, amount), "Transfer failed");
        emit RobotSpendRecorded(msg.sender, to, amount);
        emit VaultWithdraw(to, amount);
    }

    /// @notice Spec-name alias
    function updateRobotPqcKey(bytes memory newKey) external {
        require(msg.sender == ROBOT_ADMIN, "Not robot admin");
        require(!isImmutable, "Contract is immutable");
        roomiePqcKey = newKey;
        emit RoomiePqcKeyUpdated(newKey);
    }
}
