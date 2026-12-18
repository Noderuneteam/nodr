// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @title ThreatRegistry
/// @notice Publishes the Collective Immunity threat list as a Merkle root, so any wallet, dApp
///         or contract can check an address or domain against it with a proof.
/// @dev Leaves follow the OpenZeppelin StandardMerkleTree layout (double keccak of the ABI
///      encoding) and pairs are hashed in sorted order, so proofs from the backend verify here
///      and with OpenZeppelin's MerkleProof. The full list behind each root is published
///      off-chain; `datasetHash` commits to it.
contract ThreatRegistry {
    uint8 public constant KIND_ADDRESS = 0;
    uint8 public constant KIND_DOMAIN = 1;

    event RootPublished(uint64 indexed version, bytes32 root, uint32 leafCount, bytes32 datasetHash);
    event PublisherChanged(address indexed previous, address indexed next);
    event OwnershipTransferStarted(address indexed previous, address indexed next);
    event OwnershipTransferred(address indexed previous, address indexed next);

    error NotOwner();
    error NotPublisher();
    error NotPendingOwner();
    error ZeroAddress();
    error BadVersion(uint64 expected, uint64 got);
    error EmptyRootWithLeaves();

    /// @notice Account that can change the publisher (a Safe multisig).
    address public owner;
    address public pendingOwner;
    /// @notice Hot key of the backend worker. It can only publish roots; the owner can replace it.
    address public publisher;

    bytes32 public root;
    uint64 public version;
    uint64 public updatedAt;
    uint32 public leafCount;
    bytes32 public datasetHash;

    constructor(address owner_, address publisher_) {
        if (owner_ == address(0) || publisher_ == address(0)) revert ZeroAddress();
        owner = owner_;
        publisher = publisher_;
        emit OwnershipTransferred(address(0), owner_);
        emit PublisherChanged(address(0), publisher_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @notice Publish the next root. Versions are strictly sequential, so a delayed or
    ///         replayed transaction can never roll the list back.
    function publish(bytes32 newRoot, uint64 newVersion, uint32 count, bytes32 newDatasetHash) external {
        if (msg.sender != publisher) revert NotPublisher();
        if (newVersion != version + 1) revert BadVersion(version + 1, newVersion);
        if (newRoot == bytes32(0) && count != 0) revert EmptyRootWithLeaves();
        root = newRoot;
        version = newVersion;
        leafCount = count;
        datasetHash = newDatasetHash;
        updatedAt = uint64(block.timestamp);
        emit RootPublished(newVersion, newRoot, count, newDatasetHash);
    }

    function setPublisher(address next) external onlyOwner {
        if (next == address(0)) revert ZeroAddress();
        emit PublisherChanged(publisher, next);
        publisher = next;
    }

    function transferOwnership(address next) external onlyOwner {
        pendingOwner = next;
        emit OwnershipTransferStarted(owner, next);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ---- Checks ----

    function addressLeaf(address account) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(KIND_ADDRESS, account))));
    }

    /// @param domain Lowercase ASCII hostname (IDNs in punycode), without a trailing dot.
    function domainLeaf(string calldata domain) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(KIND_DOMAIN, keccak256(bytes(domain))))));
    }

    function isAddressListed(address account, bytes32[] calldata proof) external view returns (bool) {
        return _verify(proof, addressLeaf(account));
    }

    function isDomainListed(string calldata domain, bytes32[] calldata proof) external view returns (bool) {
        return _verify(proof, domainLeaf(domain));
    }

    function _verify(bytes32[] calldata proof, bytes32 leaf) private view returns (bool) {
        bytes32 current = root;
        if (current == bytes32(0)) return false;
        bytes32 h = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 p = proof[i];
            h = h < p ? keccak256(abi.encode(h, p)) : keccak256(abi.encode(p, h));
        }
        return h == current;
    }
}
