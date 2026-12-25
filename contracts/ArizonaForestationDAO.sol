// SPDX-License-Identifier: MIT
// Arizona Forestation DAO - LP Token System, Bonding Curve, Hybrid PQC Security and Robot Control
// Arbitrum One. Zero-arg constructor.

pragma solidity ^0.8.24;

import "./ObscuraPQC.sol";

interface IObsToken {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @dev Alias for tests/compat.
interface IObscuraToken is IObsToken {
    function totalDaiCollected() external view returns (uint256);
    function daiReserve() external view returns (uint256);
}

/// @notice Optional external PQC verifier (e.g. Pqcwots). Called via staticcall.
interface IPQCVerifier {
    function verify(bytes32 messageHash, bytes calldata signature, bytes calldata publicKey) external view returns (bool);
}

/// @title ArizonaForestationDAO
/// @notice Spec-compliant DAO: OBS vault, real OBS bonding-curve unlock (5B DAI),
///         epoch LP voting (100/month, 50 to propose, 1:1 votes), robot-gated
///         project/milestone spend with hybrid PQC (ECDSA sender + on-chain PQC proof).
contract ArizonaForestationDAO {
    // ===== Immutable constants (spec) =====
    address public constant OBS_TOKEN = 0x57f77AeD5605Be539C055A56fB267D38d794Ec4A;
    address public constant OBS_TOKEN_ADDRESS = 0x57f77AeD5605Be539C055A56fB267D38d794Ec4A;
    address public constant PQC_VERIFIER = 0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588;
    address public constant PQC_VERIFIER_ADDRESS = 0x5158443984BC23AAEdcc920Ee39e3f2fEA1E4588;
    address public constant ROBOT_ADMIN = 0xaF570ce3b32D765b1236635B0f541a7487A1fB8e;

    // ===== Numeric constants =====
    uint256 public constant DAYS_PER_MONTH = 30;
    uint256 public constant SECONDS_PER_DAY = 86400;
    uint256 public constant EPOCH_DURATION = DAYS_PER_MONTH * SECONDS_PER_DAY; // 30 days
    uint256 public constant BONDING_CURVE_THRESHOLD_DAI = 5_000_000_000 * 1e18;
    uint256 public constant LP_MONTHLY_AMOUNT = 100;
    uint256 public constant PROPOSAL_COST_LP = 50;
    uint256 public constant QUORUM_THRESHOLD_LP = 100;
    uint256 public constant BIMONTHLY_INTERVAL = 60 days; // 1 auth/spend per 2 months
    uint256 public constant MIN_TRANCHE_INTERVAL = 60 days; // min 60-day interval between tranche spends
    uint256 public constant MAX_BIMONTHLY_BPS = 1000; // 10% cap
    uint256 public constant MAX_MILESTONES = 24;
    uint256 public constant MIN_VOTE_DAYS = 1;
    uint256 public constant MAX_VOTE_DAYS = 30;

    // ===== Member tracking =====
    mapping(address => bool) public isMember;
    uint256 public memberCount;
    address[] private memberList;

    // LP balances - monthlyLpBalances[member][month] = LP balance for that member in that month
    mapping(address => mapping(uint256 => uint256)) public monthlyLpBalances;
    // Tracking if member claimed LP for current month
    mapping(address => mapping(uint256 => bool)) public monthlyClaimed;

    // ===== Proposal / voting =====
    struct Proposal {
        address proposer;
        address payee;
        string description;
        uint256 budgetOBS;
        uint8 milestones;
        uint64 deadline;
        bool finalized;
        bool passed;
        uint256 forVotes;
        uint256 againstVotes;
    }

    uint256 public proposalCount;
    mapping(uint256 => bool) public proposalExists;
    mapping(uint256 => Proposal) public proposals;
    mapping(uint256 => mapping(address => bool)) public hasVoted;
    mapping(uint256 => mapping(address => uint256)) public votedWeight;
    mapping(uint256 => mapping(address => bool)) public voteSupport;

    // ===== Project / milestone tranche model (robot-enforced) =====
    struct Project {
        uint256 proposalId;
        address payee;
        uint256 budgetOBS;
        uint256 released;
        uint8 milestones;
        uint8 milestonesDone;
        uint64 lastTrancheAt;
        bool completed;
    }

    uint256 public projectCount;
    mapping(uint256 => Project) public projects;
    mapping(uint256 => bool) public proposalActivated;

    // ===== Robot / PQC =====
    address public roomieRobot;
    bytes public roomiePqcKey;      // public key only (biometrics stay on MCU)
    bytes public daoPqcPublicKey;   // public key only
    bool public isImmutable;
    bool public robotConfigured;
    uint256 public robotNonce;

    // ===== Robot authorization / spend throttling =====
    uint256 public lastAuthorizationTime;
    uint256 public periodStart;
    uint256 public periodSpent;

    // Legacy structs kept for ABI/storage compatibility (not used for privileged drain)
    struct RobotAuthorization { bool active; uint256 lastAuthTimestamp; uint256 budget; uint256 spent; }
    mapping(address => RobotAuthorization) public robotAuthorizations;
    mapping(address => mapping(address => bool)) public robotAuthorizedProjects;
    mapping(address => bool) public isRoomieRobot;

    // ===== Events =====
    event MemberJoined(address indexed member);
    event LPIssued(address indexed member, uint256 month, uint256 amount);
    event LPClaimed(address indexed member, uint256 month);
    event ProposalCreated(uint256 proposalId, address creator, uint256 lpCost);
    event ProposalCreatedDetailed(uint256 indexed proposalId, address indexed proposer, address payee, uint256 budgetOBS, uint8 milestones, uint64 deadline);
    event VoteCast(uint256 proposalId, address voter, uint256 votingWeight, bool support);
    event ProposalFinalized(uint256 indexed proposalId, bool passed, uint256 forVotes, uint256 againstVotes);
    event QuorumMet(uint256 proposalId);
    event ProposalExecuted(uint256 proposalId);
    event ProjectActivated(uint256 indexed projectId, uint256 indexed proposalId, address payee, uint256 budgetOBS, uint8 milestones);
    event MilestoneReleased(uint256 indexed projectId, uint8 milestone, uint256 amount, string evidence);
    event ProjectCompleted(uint256 indexed projectId, uint256 totalReleased);
    event RoomieRobotSetup(address indexed robot);
    event RoomiePqcKeyUpdated(bytes newKey);
    event DaoPqcPublicKeyUpdated(bytes newKey);
    event RobotAuthorized(address indexed robot, uint256 budget);
    event RobotProjectAuthorized(address indexed robot, address indexed project);
    event RobotSpendRecorded(address indexed robot, address indexed project, uint256 amount);
    event VaultDeposit(address indexed from, uint256 amount);
    event VaultWithdraw(address indexed to, uint256 amount);
    event ContractImmutable();
    event FundsUnlockedAtGoal(uint256 raisedDAI);

    modifier onlyAdmin() {
        require(msg.sender == ROBOT_ADMIN, "Not robot admin");
        _;
    }

    modifier configActive() {
        require(!isImmutable, "Contract is immutable");
        _;
    }

    /// @notice Current epoch (30-day period). LP expires at epoch boundary.
    function _getCurrentMonth() internal view returns (uint256) {
        return block.timestamp / EPOCH_DURATION;
    }

    // ===== Bonding curve (REAL OBS curve read, no fake deposit) =====

    /// @notice Reads real OBS bonding-curve DAI raised.
    /// @dev Tries totalDaiCollected() then daiReserve() via staticcall/try-catch.
    function bondingCurveRaised() public view returns (uint256 raised) {
        (bool ok, bytes memory ret) = OBS_TOKEN.staticcall(abi.encodeWithSignature("totalDaiCollected()"));
        if (ok && ret.length >= 32) {
            raised = abi.decode(ret, (uint256));
            if (raised > 0) return raised;
        }
        (ok, ret) = OBS_TOKEN.staticcall(abi.encodeWithSignature("daiReserve()"));
        if (ok && ret.length >= 32) {
            raised = abi.decode(ret, (uint256));
            if (raised > 0) return raised;
        }
        return raised;
    }

    /// @notice True only when real OBS bonding curve has reached 5B DAI.
    function fundsUnlocked() public view returns (bool) {
        return bondingCurveRaised() >= BONDING_CURVE_THRESHOLD_DAI;
    }

    /// @notice Spec-named alias.
    function isBondingCurveUnlocked() external view returns (bool) {
        return fundsUnlocked();
    }

    function _requireBondingCurveUnlocked() internal view {
        require(fundsUnlocked(), "Bonding curve not reached");
    }

    // ===== Vault (OBS token) =====

    function _safeObsBalance(address account) internal view returns (uint256) {
        (bool success, bytes memory data) = OBS_TOKEN.staticcall(abi.encodeWithSignature("balanceOf(address)", account));
        if (!success || data.length < 32) return 0;
        return abi.decode(data, (uint256));
    }

    function getVaultFunds() public view returns (uint256) {
        return _safeObsBalance(address(this));
    }

    function getVaultTokenBalance() external view returns (uint256) {
        return _safeObsBalance(address(this));
    }

    receive() external payable {}

    /// @notice Deposit OBS tokens into the DAO vault.
    function vaultDeposit(uint256 amount) external {
        require(amount > 0, "Amount=0");
        require(IObsToken(OBS_TOKEN).transferFrom(msg.sender, address(this), amount), "Transfer failed");
        emit VaultDeposit(msg.sender, amount);
    }

    /// @notice Spec-name alias.
    function depositOBS(uint256 amount) external {
        require(amount > 0, "Amount=0");
        require(IObsToken(OBS_TOKEN).transferFrom(msg.sender, address(this), amount), "Transfer failed");
        emit VaultDeposit(msg.sender, amount);
    }

    /// @notice Legacy no-op style deposit disabled: bonding curve is read from real OBS curve, not fake deposits.
    /// @dev Reverts to prevent fake unlock accounting.
    function depositDAI(uint256, address) external pure {
        revert("Use real OBS bonding curve; fake DAI deposit disabled");
    }
    // ===== Membership / LP system =====

    function joinDAO() external {
        require(!isImmutable, "Contract is immutable");
        require(!isMember[msg.sender], "Already a member");
        isMember[msg.sender] = true;
        memberCount++;
        memberList.push(msg.sender);
        emit MemberJoined(msg.sender);
    }

    /// @notice Issues 100 LP to ALL members for the current month (anyone may call; epoch-gated).
    function issueMonthlyLp() external {
        require(!isImmutable, "Contract is immutable");
        uint256 currentMonth = _getCurrentMonth();
        for (uint256 i = 0; i < memberList.length; i++) {
            address member = memberList[i];
            if (monthlyLpBalances[member][currentMonth] == 0 && !monthlyClaimed[member][currentMonth]) {
                monthlyLpBalances[member][currentMonth] = LP_MONTHLY_AMOUNT;
                monthlyClaimed[member][currentMonth] = true;
                emit LPIssued(member, currentMonth, LP_MONTHLY_AMOUNT);
            }
        }
    }

    /// @notice Claim 100 LP for current epoch. LP expires at epoch end if unused.
    function claimMonthlyLP() external {
        require(!isImmutable, "Contract is immutable");
        require(isMember[msg.sender], "Not a member");
        uint256 currentMonth = _getCurrentMonth();
        require(!monthlyClaimed[msg.sender][currentMonth], "Already claimed this month");
        monthlyLpBalances[msg.sender][currentMonth] = LP_MONTHLY_AMOUNT;
        monthlyClaimed[msg.sender][currentMonth] = true;
        emit LPIssued(msg.sender, currentMonth, LP_MONTHLY_AMOUNT);
        emit LPClaimed(msg.sender, currentMonth);
    }

    function getVotingWeight(address member, uint256 monthId) external view returns (uint256) {
        require(isMember[member], "Not a member");
        return monthlyLpBalances[member][monthId];
    }

    function getVotingWeight(address member) external view returns (uint256) {
        require(isMember[member], "Not a member");
        return monthlyLpBalances[member][_getCurrentMonth()];
    }

    // ===== Governance (real on-chain tallies; robot executes funded projects) =====

    /// @notice Backward-compatible proposal creation (signaling). Costs 50 LP.
    function createProposal(string memory description, uint256 lpAmount) external {
        require(!isImmutable, "Contract is immutable");
        require(isMember[msg.sender], "Not a member");
        require(lpAmount >= PROPOSAL_COST_LP, "Insufficient LP for proposal cost");
        uint256 currentMonth = _getCurrentMonth();
        require(monthlyLpBalances[msg.sender][currentMonth] >= PROPOSAL_COST_LP, "Insufficient LP for proposal cost");
        monthlyLpBalances[msg.sender][currentMonth] -= PROPOSAL_COST_LP;

        proposalCount++;
        uint256 proposalId = proposalCount;
        proposalExists[proposalId] = true;
        proposals[proposalId] = Proposal({
            proposer: msg.sender,
            payee: address(0),
            description: description,
            budgetOBS: 0,
            milestones: 0,
            deadline: uint64(block.timestamp + 7 days),
            finalized: false,
            passed: false,
            forVotes: 0,
            againstVotes: 0
        });
        emit ProposalCreated(proposalId, msg.sender, PROPOSAL_COST_LP);
    }

    /// @notice Funded proposal creation (robot-executable after passing vote).
    function createProposal(string calldata description, address payee, uint256 budgetOBS, uint8 milestones, uint256 votingDays) external returns (uint256 proposalId) {
        require(!isImmutable, "Contract is immutable");
        require(isMember[msg.sender], "Not a member");
        require(bytes(description).length > 0, "Empty description");
        require(votingDays >= MIN_VOTE_DAYS && votingDays <= MAX_VOTE_DAYS, "Bad voting days");
        if (budgetOBS > 0) {
            require(payee != address(0), "Bad payee");
            require(milestones > 0 && milestones <= MAX_MILESTONES, "Bad milestones");
            require(budgetOBS >= milestones, "Bad budget");
        }
        uint256 currentMonth = _getCurrentMonth();
        require(monthlyLpBalances[msg.sender][currentMonth] >= PROPOSAL_COST_LP, "Insufficient LP for proposal cost");
        monthlyLpBalances[msg.sender][currentMonth] -= PROPOSAL_COST_LP;

        proposalId = ++proposalCount;
        proposalExists[proposalId] = true;
        proposals[proposalId] = Proposal({
            proposer: msg.sender,
            payee: payee,
            description: description,
            budgetOBS: budgetOBS,
            milestones: milestones,
            deadline: uint64(block.timestamp + votingDays * 1 days),
            finalized: false,
            passed: false,
            forVotes: 0,
            againstVotes: 0
        });
        emit ProposalCreated(proposalId, msg.sender, PROPOSAL_COST_LP);
        emit ProposalCreatedDetailed(proposalId, msg.sender, payee, budgetOBS, milestones, proposals[proposalId].deadline);
    }

    /// @notice Vote on proposal. 1 LP = 1 vote. Weight is caller's current-epoch LP.
    function vote(uint256 proposalId, bool support) external {
        require(!isImmutable, "Contract is immutable");
        require(isMember[msg.sender], "Not a member");
        require(proposalExists[proposalId], "Proposal does not exist");
        Proposal storage p = proposals[proposalId];
        require(block.timestamp <= p.deadline, "Voting closed");
        require(!hasVoted[proposalId][msg.sender], "Already voted");

        uint256 currentMonth = _getCurrentMonth();
        uint256 votingWeight = monthlyLpBalances[msg.sender][currentMonth];
        // Allow 0-weight vote record? No - but keep permissive for existing behavior; weight 0 has no effect.
        hasVoted[proposalId][msg.sender] = true;
        votedWeight[proposalId][msg.sender] = votingWeight;
        voteSupport[proposalId][msg.sender] = support;
        if (support) p.forVotes += votingWeight;
        else p.againstVotes += votingWeight;
        emit VoteCast(proposalId, msg.sender, votingWeight, support);
    }

    /// @notice Finalize proposal after deadline. Passes when for > against and quorum met.
    function finalizeProposal(uint256 proposalId) external {
        Proposal storage p = proposals[proposalId];
        require(proposalExists[proposalId], "Proposal does not exist");
        require(block.timestamp > p.deadline, "Voting open");
        require(!p.finalized, "Already finalized");
        p.finalized = true;
        p.passed = p.forVotes > p.againstVotes && p.forVotes >= QUORUM_THRESHOLD_LP;
        emit ProposalFinalized(proposalId, p.passed, p.forVotes, p.againstVotes);
        if (p.passed) emit QuorumMet(proposalId);
    }

    function getTotalActiveLpSupply() external view returns (uint256) {
        uint256 total = 0;
        uint256 currentMonth = _getCurrentMonth();
        for (uint256 i = 0; i < memberList.length; i++) {
            total += monthlyLpBalances[memberList[i]][currentMonth];
        }
        return total;
    }

    function getMemberCount() external view returns (uint256) {
        return memberCount;
    }

    function isMemberAddress(address member) external view returns (bool) {
        return isMember[member];
    }
    // ===== Robot setup (ROBOT_ADMIN only, revocable) =====

    /// @notice Setup roomie robot and PQC public key. Callable ASAP after deploy by ROBOT_ADMIN.
    /// @dev Only public key stored on-chain. Biometric templates NEVER on-chain (MCU only).
    function setupRoomieRobotAndLock(address robot, bytes calldata pqcPublicKey) external onlyAdmin configActive {
        require(robot != address(0), "Invalid robot address");
        require(pqcPublicKey.length > 0, "Bad PQC key");
        roomieRobot = robot;
        isRoomieRobot[robot] = true;
        roomiePqcKey = pqcPublicKey;
        daoPqcPublicKey = pqcPublicKey;
        robotConfigured = true;
        emit RoomieRobotSetup(robot);
        emit RoomiePqcKeyUpdated(pqcPublicKey);
    }

    function updateRoomiePqcKey(bytes memory newKey) external onlyAdmin configActive {
        require(newKey.length > 0, "Bad PQC key");
        roomiePqcKey = newKey;
        daoPqcPublicKey = newKey;
        emit RoomiePqcKeyUpdated(newKey);
        emit DaoPqcPublicKeyUpdated(newKey);
    }

    function updateDaoPqcPublicKey(bytes memory newKey) external onlyAdmin configActive {
        require(newKey.length > 0, "Bad PQC key");
        daoPqcPublicKey = newKey;
        roomiePqcKey = newKey;
        emit DaoPqcPublicKeyUpdated(newKey);
        emit RoomiePqcKeyUpdated(newKey);
    }

    /// @notice Spec-name alias.
    function updateRobotPqcKey(bytes memory newKey) external onlyAdmin configActive {
        require(newKey.length > 0, "Bad PQC key");
        roomiePqcKey = newKey;
        daoPqcPublicKey = newKey;
        emit RoomiePqcKeyUpdated(newKey);
        emit DaoPqcPublicKeyUpdated(newKey);
    }

    /// @notice Irreversibly revokes config updates. Admin signs update then revokes.
    function revokeAndUpdatePermissions() external onlyAdmin configActive {
        require(robotConfigured, "Robot not configured");
        isImmutable = true;
        emit ContractImmutable();
    }

    /// @notice Alias.
    function revokeRobotConfigUpdates() external onlyAdmin configActive {
        require(robotConfigured, "Robot not configured");
        isImmutable = true;
        emit ContractImmutable();
    }

    // ===== Hybrid PQC verification =====

    function _verifyRobotPqc(bytes32 digest, bytes calldata pqcSignature) internal view returns (bool) {
        if (daoPqcPublicKey.length == 0) return false;
        bytes32 pkHash = keccak256(daoPqcPublicKey);

        // (a) External verifier staticcall (hardcoded PQC_VERIFIER). Try (digest,sig,pubkeyBytes).
        (bool ok, bytes memory ret) = PQC_VERIFIER.staticcall(
            abi.encodeWithSignature("verify(bytes32,bytes,bytes)", digest, pqcSignature, daoPqcPublicKey)
        );
        if (ok && ret.length >= 32 && abi.decode(ret, (bool))) return true;
        // (a2) Compat: (digest,sig,keyHash)
        (ok, ret) = PQC_VERIFIER.staticcall(
            abi.encodeWithSignature("verify(bytes32,bytes,bytes32)", digest, pqcSignature, pkHash)
        );
        if (ok && ret.length >= 32 && abi.decode(ret, (bool))) return true;

        // (b) Native on-chain WOTS+ fallback (ObscuraPQC). No insecure hash-commitment fallback.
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

    function _robotGate(bytes32 digest, uint256 nonce, bytes calldata pqcSignature) internal {
        require(msg.sender == roomieRobot, "Only robot (ECDSA)");
        require(roomieRobot != address(0), "Robot not set");
        require(nonce == robotNonce, "Bad nonce");
        require(_verifyRobotPqc(digest, pqcSignature), "PQC verification failed");
        unchecked { ++robotNonce; }
    }

    // ===== Robot-gated project execution (tied to proposals/votes) =====

    /// @notice Robot activates a passed funded proposal into a tracked project.
    function robotActivateProject(uint256 proposalId, uint256 nonce, bytes calldata pqcSignature) external returns (uint256 projectId) {
        bytes32 digest = keccak256(abi.encode(address(this), block.chainid, "ACTIVATE", proposalId, nonce, keccak256(daoPqcPublicKey)));
        _robotGate(digest, nonce, pqcSignature);

        Proposal storage p = proposals[proposalId];
        require(proposalExists[proposalId], "Proposal does not exist");
        require(p.finalized, "Not finalized");
        require(p.passed, "Proposal failed");
        require(p.budgetOBS > 0 && p.payee != address(0), "Not funded proposal");
        require(!proposalActivated[proposalId], "Already activated");
        proposalActivated[proposalId] = true;

        projectId = ++projectCount;
        projects[projectId] = Project({
            proposalId: proposalId,
            payee: p.payee,
            budgetOBS: p.budgetOBS,
            released: 0,
            milestones: p.milestones,
            milestonesDone: 0,
            lastTrancheAt: 0,
            completed: false
        });
        emit ProjectActivated(projectId, proposalId, p.payee, p.budgetOBS, p.milestones);
        emit ProposalExecuted(proposalId);
    }

    /// @notice Robot completes one milestone tranche. Enforces 5B unlock, 60-day interval, budget, completion.
    function robotCompleteMilestone(uint256 projectId, uint256 amount, string calldata evidence, uint256 nonce, bytes calldata pqcSignature) external {
        bytes32 digest = keccak256(abi.encode(address(this), block.chainid, "MILESTONE", projectId, amount, keccak256(bytes(evidence)), nonce, keccak256(daoPqcPublicKey)));
        _robotGate(digest, nonce, pqcSignature);
        _executeMilestone(projectId, amount, evidence);
    }

    /// @notice Spec-name spend function (robot-only, hybrid PQC, 60-day/10%/project tracked).
    /// @dev Tied to a tracked project milestone; cannot bypass 5B unlock or 60-day interval.
    function authorizeBimonthlySpend(uint256 projectId, uint256 amount, string calldata milestone, uint256 nonce, bytes calldata pqcSignature) external {
        bytes32 digest = keccak256(abi.encode(address(this), block.chainid, "SPEND", projectId, amount, keccak256(bytes(milestone)), nonce, keccak256(daoPqcPublicKey)));
        _robotGate(digest, nonce, pqcSignature);
        _executeMilestone(projectId, amount, milestone);
    }

    /// @notice Backward-compatible signature alias (no project id) - disabled to prevent untracked drains.
    function authorizeBimonthlySpend(address, uint256, string calldata, uint256, bytes calldata) external pure {
        revert("Use authorizeBimonthlySpend(projectId,amount,milestone,nonce,pqcSignature)");
    }

    function _executeMilestone(uint256 projectId, uint256 amount, string memory evidence) internal {
        _requireBondingCurveUnlocked();
        Project storage pr = projects[projectId];
        require(pr.payee != address(0), "No project");
        require(!pr.completed, "Project done");
        require(bytes(evidence).length > 0, "Evidence required");
        require(amount > 0, "Amount=0");

        // 1 authorization/spend per 60 days
        require(block.timestamp >= lastAuthorizationTime + BIMONTHLY_INTERVAL, "Auth too soon (60 days)");
        require(block.timestamp >= uint256(pr.lastTrancheAt) + MIN_TRANCHE_INTERVAL, "Tranche too soon (60 days)");

        uint8 next = pr.milestonesDone + 1;
        require(next <= pr.milestones, "No milestones left");
        uint256 tranche = next == pr.milestones ? (pr.budgetOBS - pr.released) : (pr.budgetOBS / pr.milestones);
        require(amount == tranche, "Amount must equal tranche");
        require(pr.released + amount <= pr.budgetOBS, "Exceeds budget");

        uint256 vaultBal = _safeObsBalance(address(this));
        uint256 maxSpend = (vaultBal * MAX_BIMONTHLY_BPS) / 10000;
        require(amount <= maxSpend, "Exceeds 10% cap");
        require(amount <= vaultBal, "Insufficient vault");

        // effects
        pr.milestonesDone = next;
        pr.released += amount;
        pr.lastTrancheAt = uint64(block.timestamp);
        pr.completed = next >= pr.milestones;
        lastAuthorizationTime = block.timestamp;
        periodStart = block.timestamp;
        periodSpent = amount;

        require(IObsToken(OBS_TOKEN).transfer(pr.payee, amount), "Transfer failed");
        emit MilestoneReleased(projectId, next, amount, evidence);
        emit RobotSpendRecorded(roomieRobot, pr.payee, amount);
        emit VaultWithdraw(pr.payee, amount);
        if (pr.completed) emit ProjectCompleted(projectId, pr.released);
    }

    /// @notice No admin drain. Vault OBS is released only by robot PQC milestone execution after 5B unlock.
    function vaultWithdraw(uint256, address) external pure {
        revert("No admin drain; use robot milestone execution");
    }

    /// @notice Legacy robot authorization functions disabled (no bypass path).
    function authorizeRobotSpending(address) external pure { revert("Use robot PQC milestone execution"); }
    function authorizeProjectSpending(address, address) external pure { revert("Use robot PQC milestone execution"); }
    function recordRobotSpend(address, address, uint256, bytes calldata) external pure { revert("Use robot PQC milestone execution"); }

    function verifyPQ(address signer, bytes calldata, bytes calldata signature) external view {
        require(msg.sender == signer, "Not authorized");
        // Minimal compatibility check: signature must be non-empty and key configured.
        require(daoPqcPublicKey.length > 0 && signature.length > 0, "Invalid PQ signature");
    }
}
