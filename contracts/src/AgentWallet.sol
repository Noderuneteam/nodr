// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @title AgentWallet
/// @notice A wallet a person fills and a program spends from, inside limits the person set.
///         The owner has full control and needs nobody's permission. The agent can only make
///         payments, and each one needs three things: the agent's own transaction, a signature
///         from the guard for exactly that payment, and room left under the owner's limits.
/// @dev The guard can refuse a payment but can never start one. If the agent's machine and the
///      guard are both taken over, the loss is still capped by the limits per payment and day.
///      The agent picks a token, a recipient and an amount, never calldata. A contract that is paid in
///      ETH still runs its own code, so it may send something back.
contract AgentWallet {
    struct Limit {
        uint128 perPayment;
        uint128 perDay;
    }

    struct Spent {
        uint64 day;
        uint128 amount;
    }

    event AgentSet(address indexed agent, uint64 until);
    event GuardSet(address indexed guard);
    event LimitSet(address indexed token, uint128 perPayment, uint128 perDay);
    event RecipientSet(address indexed recipient, bool allowed);
    event ListedOnlySet(bool listedOnly);
    event Paid(address indexed token, address indexed to, uint256 amount, uint256 nonce);
    event Executed(address indexed to, uint256 value, bytes data);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    error NotOwner();
    error NotAgent();
    error AgentExpired();
    error ZeroAddress();
    error ZeroAmount();
    error BadLimit();
    error SignatureExpired();
    error BadGuardSignature();
    error OverPaymentLimit(uint256 limit);
    error OverDailyLimit(uint256 left);
    error RecipientNotListed();
    error TransferFailed();

    /// @notice Stands for the chain's own coin (ETH) wherever a token address is expected.
    address public constant NATIVE = address(0);

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant PAYMENT_TYPEHASH =
        keccak256("Payment(address agent,address token,address to,uint256 amount,uint256 nonce,uint256 deadline)");
    /// @dev Above this, a signature has a second valid form (EIP-2).
    uint256 private constant HALF_ORDER = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    address public immutable owner;
    address public guard;
    address public agent;
    /// @notice The agent can pay until this time (unix seconds).
    uint64 public agentUntil;
    /// @notice When set, the agent can only pay addresses the owner listed.
    bool public listedOnly;
    /// @notice Counts payments. A guard signature is for one number, so it works once.
    uint256 public nonce;

    mapping(address token => Limit) public limits;
    mapping(address token => Spent) private _spent;
    mapping(address recipient => bool) public listed;

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address owner_, address guard_) {
        if (owner_ == address(0) || guard_ == address(0)) revert ZeroAddress();
        owner = owner_;
        guard = guard_;
        emit GuardSet(guard_);
    }

    receive() external payable {}

    // ------------------------------------------------------------------ the agent

    /// @notice Pay `to`. Only the agent can call this, with the guard's signature for this payment.
    /// @param token The ERC-20 token, or the zero address for ETH.
    function pay(address token, address to, uint256 amount, uint256 deadline, bytes calldata guardSignature) external {
        if (msg.sender != agent) revert NotAgent();
        if (block.timestamp >= agentUntil) revert AgentExpired();
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (block.timestamp > deadline) revert SignatureExpired();
        if (listedOnly && !listed[to]) revert RecipientNotListed();

        Limit memory limit = limits[token];
        if (amount > limit.perPayment) revert OverPaymentLimit(limit.perPayment);
        uint256 left = leftToday(token);
        if (amount > left) revert OverDailyLimit(left);

        uint256 used = nonce;
        bytes32 digest = paymentDigest(msg.sender, token, to, amount, used, deadline);
        if (_signer(digest, guardSignature) != guard) revert BadGuardSignature();

        // All state is written before anything leaves, so a recipient that calls back finds
        // this payment already counted and its signature already spent.
        nonce = used + 1;
        uint64 today = _today();
        uint128 before = _spent[token].day == today ? _spent[token].amount : 0;
        // Safe: amount <= left = perDay - before, and perDay is a uint128.
        _spent[token] = Spent(today, before + uint128(amount));

        _send(token, to, amount);
        emit Paid(token, to, amount, used);
    }

    /// @notice What the agent may still spend of a token today (UTC).
    function leftToday(address token) public view returns (uint256) {
        uint256 perDay = limits[token].perDay;
        Spent memory s = _spent[token];
        uint256 used = s.day == _today() ? s.amount : 0;
        return used >= perDay ? 0 : perDay - used;
    }

    /// @notice What the guard signs for a payment (EIP-712).
    function paymentDigest(address agent_, address token, address to, uint256 amount, uint256 nonce_, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        bytes32 domain = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH, keccak256("Noderune Agent Wallet"), keccak256("1"), block.chainid, address(this)
            )
        );
        bytes32 payment = keccak256(abi.encode(PAYMENT_TYPEHASH, agent_, token, to, amount, nonce_, deadline));
        return keccak256(abi.encodePacked("\x19\x01", domain, payment));
    }

    // ------------------------------------------------------------------ the owner

    /// @notice Choose the agent, its limits and its money for network fees in one transaction.
    ///         ETH sent along stays in this wallet, apart from `agentGas`.
    /// @param agentGas ETH passed on from this wallet to the agent, which pays its own network fees.
    function setUp(
        address agent_,
        uint64 until,
        uint256 agentGas,
        address[] calldata tokens,
        Limit[] calldata newLimits
    ) external payable onlyOwner {
        if (tokens.length != newLimits.length) revert BadLimit();
        for (uint256 i; i < tokens.length; ++i) {
            _setLimit(tokens[i], newLimits[i].perPayment, newLimits[i].perDay);
        }
        _setAgent(agent_, until);
        if (agentGas != 0) {
            if (agent_ == address(0)) revert ZeroAddress();
            _send(NATIVE, agent_, agentGas);
        }
    }

    /// @notice Change the agent or its end time. The zero address stops it at once.
    function setAgent(address agent_, uint64 until) external onlyOwner {
        _setAgent(agent_, until);
    }

    /// @notice Set what the agent may spend of a token. Zero for both means none.
    function setLimit(address token, uint128 perPayment, uint128 perDay) external onlyOwner {
        _setLimit(token, perPayment, perDay);
    }

    function setListedOnly(bool listedOnly_) external onlyOwner {
        listedOnly = listedOnly_;
        emit ListedOnlySet(listedOnly_);
    }

    function setRecipient(address recipient, bool allowed) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        listed[recipient] = allowed;
        emit RecipientSet(recipient, allowed);
    }

    /// @notice Replace the guard, for example with one the owner runs.
    function setGuard(address guard_) external onlyOwner {
        if (guard_ == address(0)) revert ZeroAddress();
        guard = guard_;
        emit GuardSet(guard_);
    }

    /// @notice Take out ETH or an ERC-20 token, at any time. No guard, no limit, no waiting.
    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        _send(token, to, amount);
        emit Withdrawn(token, to, amount);
    }

    /// @notice Any other call the owner wants this wallet to make, for example to take out an NFT or a
    ///         token that does not follow the standard. The wallet can never call itself this way:
    ///         everything that changes it asks for the owner or the agent as the sender.
    function execute(address to, uint256 value, bytes calldata data) external onlyOwner returns (bytes memory) {
        if (to == address(0) || to == address(this)) revert ZeroAddress();
        (bool ok, bytes memory result) = to.call{value: value}(data);
        if (!ok) revert TransferFailed();
        emit Executed(to, value, data);
        return result;
    }

    // ------------------------------------------------------------------ inside

    function _setAgent(address agent_, uint64 until) private {
        agent = agent_;
        agentUntil = until;
        emit AgentSet(agent_, until);
    }

    function _setLimit(address token, uint128 perPayment, uint128 perDay) private {
        if (perPayment > perDay) revert BadLimit();
        limits[token] = Limit(perPayment, perDay);
        emit LimitSet(token, perPayment, perDay);
    }

    function _today() private view returns (uint64) {
        return uint64(block.timestamp / 1 days);
    }

    /// @dev Handles tokens that return nothing from `transfer`.
    function _send(address token, address to, uint256 amount) private {
        if (token == NATIVE) {
            (bool sent,) = to.call{value: amount}("");
            if (!sent) revert TransferFailed();
            return;
        }
        (bool ok, bytes memory out) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (out.length != 0 && (out.length < 32 || !abi.decode(out, (bool))))) revert TransferFailed();
        if (out.length == 0 && token.code.length == 0) revert TransferFailed();
    }

    /// @dev Zero for anything malformed. `guard` is never zero, so zero never matches.
    function _signer(bytes32 digest, bytes calldata signature) private pure returns (address) {
        if (signature.length != 65) return address(0);
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        if (uint256(s) > HALF_ORDER) return address(0);
        return ecrecover(digest, uint8(signature[64]), r, s);
    }
}

/// @title AgentWalletFactory
/// @notice Makes one AgentWallet per person. It has no owner and no power over the wallets.
contract AgentWalletFactory {
    event Created(address indexed owner, address wallet);

    error AlreadyCreated(address wallet);

    /// @notice The guard new wallets start with. Each owner can replace it in their own wallet.
    address public immutable guard;

    mapping(address owner => address wallet) public walletOf;
    mapping(address wallet => bool) public isWallet;

    constructor(address guard_) {
        if (guard_ == address(0)) revert AgentWallet.ZeroAddress();
        guard = guard_;
    }

    /// @notice Make the caller's wallet. The caller owns it, and its address depends on the caller alone.
    function create() external returns (address wallet) {
        if (walletOf[msg.sender] != address(0)) revert AlreadyCreated(walletOf[msg.sender]);
        wallet = address(new AgentWallet{salt: bytes32(uint256(uint160(msg.sender)))}(msg.sender, guard));
        walletOf[msg.sender] = wallet;
        isWallet[wallet] = true;
        emit Created(msg.sender, wallet);
    }
}
