import { keccak256, toBytes, type Hex } from "viem";
import { buildThreatTree, threatLeaf, type ThreatTree } from "./merkle.js";

export interface DatasetEntry {
  kind: "address" | "domain";
  value: string;
  reason: string;
}

export interface Dataset {
  /** Entries sorted by kind, then value: the canonical order that dataset_hash commits to. */
  entries: DatasetEntry[];
  tree: ThreatTree;
  root: Hex;
  leafCount: number;
  /** keccak256 of the canonical JSON of `entries`, published with the root. */
  datasetHash: Hex;
}

/**
 * Build the published list and its Merkle root. Values must already be normalized
 * (lowercase address, lowercase punycode hostname); the database guarantees that.
 */
export function buildDataset(input: DatasetEntry[]): Dataset {
  const seen = new Set<string>();
  const entries = input
    .map((e) => ({ kind: e.kind, value: e.value.toLowerCase(), reason: e.reason }))
    .filter((e) => {
      const k = `${e.kind}:${e.value}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) =>
      a.kind === b.kind ? (a.value < b.value ? -1 : a.value > b.value ? 1 : 0) : a.kind < b.kind ? -1 : 1,
    );
  const tree = buildThreatTree(entries.map((e) => threatLeaf(e.kind, e.value)));
  const canonical = JSON.stringify(entries.map((e) => [e.kind, e.value, e.reason]));
  return {
    entries,
    tree,
    root: tree.root,
    leafCount: tree.leaves.length,
    datasetHash: keccak256(toBytes(canonical)),
  };
}
