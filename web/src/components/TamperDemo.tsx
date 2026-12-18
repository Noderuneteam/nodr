import { useMemo, useState } from "react";
import { buildThreatTree, threatLeaf } from "../../../packages/immunity/src/merkle";

const PUBLISHED = [
  "claim-usdg.example",
  "noderune-support.example",
  "free-mint-now.example",
  "wallet-sync.example",
  "rh-airdrop.example",
];
const leaf = (domain: string) => threatLeaf("domain", domain.trim().toLowerCase());
const rootOf = (list: string[]) => buildThreatTree(list.filter((d) => d.trim()).map(leaf)).root;
const ORIGINAL = rootOf(PUBLISHED);

/** Edit a made-up list and watch its fingerprint break. The maths is the code that builds the real one. */
export default function TamperDemo() {
  const [list, setList] = useState(PUBLISHED);
  const root = useMemo(() => rootOf(list), [list]);
  const same = root === ORIGINAL;
  return (
    <div className="tamper" data-ok={same}>
      <div className="tamper-list">
        {list.map((d, i) => (
          <label key={i} data-changed={d !== PUBLISHED[i]}>
            <span className="sr">Entry {i + 1}</span>
            <input
              value={d}
              maxLength={60}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setList(list.map((x, k) => (k === i ? e.target.value : x)))}
            />
            <code key={leaf(d || " ")}>{d.trim() ? `${leaf(d).slice(2, 12)}…` : "removed"}</code>
          </label>
        ))}
      </div>
      <div className="tamper-roots">
        <div>
          <p>Published fingerprint</p>
          <code>{ORIGINAL}</code>
        </div>
        <div>
          <p>Fingerprint of your version</p>
          <code key={root} className="fresh-code">
            {root}
          </code>
        </div>
        <p className="tamper-say" role="status">
          {same
            ? "They match. This is the list we published."
            : "They don’t match. Somebody touched the list."}
        </p>
        <button type="button" className="button" disabled={same} onClick={() => setList(PUBLISHED)}>
          Put it back
        </button>
      </div>
    </div>
  );
}
