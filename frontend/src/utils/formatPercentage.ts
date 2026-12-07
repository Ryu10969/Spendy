export function percentage(numerator: bigint, denominator: bigint): string {
  if (denominator <= 0n) throw new Error("割合の分母は正の整数が必要です。");
  const absolute = numerator < 0n ? -numerator : numerator;
  const rounded = (absolute * 10000n * 2n + denominator) / (denominator * 2n);
  return `${numerator < 0n && rounded > 0n ? "-" : ""}${rounded / 100n}.${String(rounded % 100n).padStart(2, "0")}`;
}
