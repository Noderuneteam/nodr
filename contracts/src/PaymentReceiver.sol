// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @title PaymentReceiver
/// @notice Receives ETH payments for Noderune credit and emits one event per payment,
///         so the backend can credit payers from logs instead of balance deltas.
/// @dev `receive()` only emits an event (no storage reads or writes) so that senders
///      using the 2300-gas stipend (`transfer`/`send`) still succeed. ETH that arrives
///      without calling this contract (e.g. selfdestruct) is never credited.
contract PaymentReceiver {
    /// @param payer The account that sent the ETH.
    /// @param beneficiary The account whose Noderune credit increases.
    event EthReceived(address indexed payer, address indexed beneficiary, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);

    error NotOwner();
    error ZeroAddress();
    error ZeroAmount();
    error TransferFailed();

    /// @notice Treasury (a Safe multisig). Immutable: no SLOAD and no ownership transfer.
    address public immutable owner;

    constructor(address owner_) {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
    }

    /// @notice Plain transfer: the sender is credited. Zero-value calls revert so the
    ///         payment log cannot be spammed for free.
    receive() external payable {
        if (msg.value == 0) revert ZeroAmount();
        emit EthReceived(msg.sender, msg.sender, msg.value);
    }

    /// @notice Pay on behalf of another account (smart accounts, third parties).
    function payFor(address beneficiary) external payable {
        if (beneficiary == address(0)) revert ZeroAddress();
        if (msg.value == 0) revert ZeroAmount();
        emit EthReceived(msg.sender, beneficiary, msg.value);
    }

    /// @notice Move collected ETH to the treasury or another address chosen by the owner.
    /// @dev No reentrancy guard needed: a reentering recipient is not `owner`, and the
    ///      contract keeps no accounting state that a callback could corrupt.
    function withdraw(address payable to, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        if (to == address(0)) revert ZeroAddress();
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(to, amount);
    }

    /// @notice Move ERC-20 tokens (e.g. USDG paid to this address) out. Handles tokens
    ///         that return no value from `transfer`.
    function withdrawToken(address token, address to, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        if (to == address(0) || token == address(0)) revert ZeroAddress();
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
        if (data.length == 0 && token.code.length == 0) revert TransferFailed();
        emit TokenWithdrawn(token, to, amount);
    }

    event TokenWithdrawn(address indexed token, address indexed to, uint256 amount);
}
