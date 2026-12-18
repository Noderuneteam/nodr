import { concat, encodeAbiParameters, getAddress, keccak256, toBytes, type Address, type Hex } from "viem";

export type ThreatLeafKind = "address" | "domain";

const ZERO: Hex = `0x${"00".repeat(32)}`;
const KIND = { address: 0, domain: 1 } as const;

/**
 * Leaf for one threat, identical to ThreatRegistry.addressLeaf / domainLeaf: the
 * OpenZeppelin StandardMerkleTree layout (double keccak of the ABI encoding), which keeps
 * a leaf from ever being mistaken for an inner node.
 */
export function threatLeaf(kind: ThreatLeafKind, value: string): Hex {
  const inner =
    kind === "address"
      ? keccak256(
          encodeAbiParameters(
            [{ type: "uint8" }, { type: "address" }],
            [KIND.address, getAddress(value as Address)],
          ),
        )
      : keccak256(
          encodeAbiParameters(
            [{ type: "uint8" }, { type: "bytes32" }],
            [KIND.domain, keccak256(toBytes(value))],
          ),
        );
  return keccak256(inner);
}

/** Hash a pair in sorted order, as ThreatRegistry._verify and OpenZeppelin MerkleProof do. */
export function hashPair(a: Hex, b: Hex): Hex {
  return BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

export interface ThreatTree {
  root: Hex;
  /** Sorted, unique leaves. */
  leaves: Hex[];
  proof(leaf: Hex): Hex[] | null;
}

/**
 * Build the tree over a set of leaves. Leaves are sorted and de-duplicated, so the root
 * depends only on the set. An odd node at the end of a layer moves up unchanged, so its
 * proof simply has no sibling at that level. The empty set has root 0x00…00, which the
 * contract treats as "nothing listed".
 */
export function buildThreatTree(input: Hex[]): ThreatTree {
  const leaves = [...new Set(input.map((l) => l.toLowerCase() as Hex))].sort((a, b) =>
    BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
  );
  const layers: Hex[][] = [leaves];
  while (layers[layers.length - 1]!.length > 1) {
    const prev = layers[layers.length - 1]!;
    const next: Hex[] = [];
    for (let i = 0; i < prev.length; i += 2)
      next.push(i + 1 < prev.length ? hashPair(prev[i]!, prev[i + 1]!) : prev[i]!);
    layers.push(next);
  }
  const root = leaves.length === 0 ? ZERO : layers[layers.length - 1]![0]!;
  const index = new Map(leaves.map((l, i) => [l, i]));
  return {
    root,
    leaves,
    proof(leaf) {
      let i = index.get(leaf.toLowerCase() as Hex);
      if (i === undefined) return null;
      const out: Hex[] = [];
      for (const layer of layers.slice(0, -1)) {
        const sibling = i % 2 === 0 ? i + 1 : i - 1;
        if (sibling < layer.length) out.push(layer[sibling]!);
        i = Math.floor(i / 2);
      }
      return out;
    },
  };
}

export function verifyProof(root: Hex, leaf: Hex, proof: Hex[]): boolean {
  if (root.toLowerCase() === ZERO) return false;
  return proof.reduce((h, p) => hashPair(h, p), leaf).toLowerCase() === root.toLowerCase();
}
