import { describe, expect, it } from "vitest";
import { keccak256, toHex } from "viem";
import { buildThreatTree, threatLeaf, verifyProof } from "./merkle.js";

const leaves = (n: number) => Array.from({ length: n }, (_, i) => keccak256(toHex(`leaf-${i}`)));

describe("threat Merkle tree", () => {
  it("matches the ThreatRegistry vectors", () => {
    const t = buildThreatTree([
      threatLeaf("address", "0x00000000000000000000000000000000000000Ba"),
      threatLeaf("address", "0x00000000000000000000000000000000000000Bb"),
      threatLeaf("domain", "evil-claim.xyz"),
      threatLeaf("address", "0x00000000000000000000000000000000000000Bc"),
      threatLeaf("domain", "xn--exmple-4nf.com"),
    ]);
    expect(t.root).toBe("0x515a4935f0c7bbe60d86c9b0047571b8744ac1bb3527febee512f684a2be1984");
  });

  it("proves every leaf for many tree sizes, and nothing else", () => {
    for (const n of [1, 2, 3, 4, 5, 7, 8, 9, 31, 100]) {
      const set = leaves(n);
      const t = buildThreatTree(set);
      for (const l of set) expect(verifyProof(t.root, l, t.proof(l)!)).toBe(true);
      expect(t.proof(keccak256(toHex("absent")))).toBeNull();
      expect(verifyProof(t.root, keccak256(toHex("absent")), t.proof(set[0]!)!)).toBe(false);
    }
  });

  it("depends only on the set, not on order or duplicates", () => {
    const set = leaves(9);
    const a = buildThreatTree(set).root;
    expect(buildThreatTree([...set].reverse()).root).toBe(a);
    expect(
      buildThreatTree([...set, set[3]!, set[3]!.toUpperCase().replace("0X", "0x") as `0x${string}`]).root,
    ).toBe(a);
  });

  it("has a zero root for the empty set, which proves nothing", () => {
    const t = buildThreatTree([]);
    expect(t.root).toBe(`0x${"00".repeat(32)}`);
    expect(verifyProof(t.root, leaves(1)[0]!, [])).toBe(false);
  });

  it("keeps address and domain leaves apart, and addresses case-insensitive", () => {
    expect(threatLeaf("address", "0x00000000000000000000000000000000000000ba")).toBe(
      threatLeaf("address", "0x00000000000000000000000000000000000000BA"),
    );
    expect(threatLeaf("domain", "a.xyz")).not.toBe(threatLeaf("domain", "A.xyz"));
  });
});
