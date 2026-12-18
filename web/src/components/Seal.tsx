import { useEffect, useRef } from "react";
import { drawSeal } from "../scripts/seal";

/** A rosette woven from the bytes of whatever was checked: the same input always draws the same one. */
export default function Seal({
  of,
  torn = 0,
  className = "seal",
}: {
  of: string;
  torn?: number;
  className?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => (ref.current ? drawSeal(ref.current, of, torn) : undefined), [of, torn]);
  return <canvas ref={ref} className={className} aria-hidden="true" />;
}
