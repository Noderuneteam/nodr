import { useEffect, useState } from "react";
import { chargeFor, reservationFor } from "../../../packages/compute/src/pricing";
import { micro, span } from "../lib/money";
import { load, offerName, type Offers } from "../scripts/live";

interface Machine {
  id: string;
  kind: string;
  name: string;
  /** Millionths of a dollar an hour, as the API quotes it. */
  price: bigint;
  none: boolean;
}

// Rates of 18 December 2026, used until the live ones arrive.
const FALLBACK: Machine[] = [
  { id: "box-2", kind: "cpu", name: "2 vCPU, 4 GB RAM", price: 81_562n, none: false },
  { id: "box-4", kind: "cpu", name: "4 vCPU, 8 GB RAM", price: 163_124n, none: false },
  { id: "rtx-a5000", kind: "gpu", name: "RTX A5000, 24 GB", price: 359_905n, none: false },
  { id: "a40", kind: "gpu", name: "A40, 48 GB", price: 775_905n, none: false },
];
const usd = (m: bigint) => `$${(Number(m) / 1e6).toFixed(m < 1_000_000n ? 3 : 2)}`;

/** Held, charged and returned, worked out with the same code that bills a rental. */
export default function CostDemo() {
  const [machines, setMachines] = useState(FALLBACK);
  const [cap, setCap] = useState(120);
  const [id, setId] = useState("box-2");
  const [booked, setBooked] = useState(60);
  const [used, setUsed] = useState(25);
  useEffect(() => {
    void load<Offers>("compute/offers").then((r) => {
      if (!r?.enabled || r.offers.length === 0) return;
      setCap(r.maxMinutes);
      setMachines(
        r.offers.map((o) => ({
          id: o.id,
          kind: o.kind,
          name: offerName(o),
          price: micro(o.pricePerHourUsd),
          none: o.availability === "none",
        })),
      );
    });
  }, []);
  const m = machines.find((x) => x.id === id) ?? machines[0]!;
  const length = Math.min(booked, cap);
  const ran = Math.min(used, length);
  const held = reservationFor(length * 60, m.price);
  const paid = chargeFor(ran * 60, m.price);
  const share = held === 0n ? 0 : Number(paid) / Number(held);
  return (
    <div className="cost">
      <div className="cost-form">
        <label>
          Machine
          <select value={m.id} onChange={(e) => setId(e.target.value)}>
            {(["cpu", "gpu"] as const).map((kind) => (
              <optgroup key={kind} label={kind === "cpu" ? "Agent boxes" : "GPUs"}>
                {machines
                  .filter((x) => x.kind === kind)
                  .map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name}, {usd(x.price)} an hour{x.none ? " (none free now)" : ""}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label>
          <span>
            You book <b>{span(length)}</b>
          </span>
          <input
            type="range"
            min={10}
            max={cap}
            step={5}
            value={length}
            onChange={(e) => setBooked(Number(e.target.value))}
          />
        </label>
        <label>
          <span>
            You stop it after <b>{span(ran)}</b>
          </span>
          <input
            type="range"
            min={1}
            max={length}
            value={ran}
            onChange={(e) => setUsed(Number(e.target.value))}
          />
        </label>
      </div>
      <div className="cost-out" role="status">
        <p className="cost-paid">{usd(paid)}</p>
        <p>is what you pay.</p>
        <div className="habits-bar" aria-hidden="true">
          <i style={{ transform: `scaleX(${share})` }} />
        </div>
        <p>
          {usd(held)} is set aside when you start.{" "}
          {paid === held
            ? "You used all of it."
            : `${usd(held - paid)} goes back to your balance when you stop.`}
        </p>
      </div>
    </div>
  );
}
