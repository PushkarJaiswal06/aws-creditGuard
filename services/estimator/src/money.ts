import type { Money } from '@credit-guard/contracts';

export interface RationalUsd {
  readonly num: bigint;
  readonly den: bigint;
}

export const ZERO_USD: RationalUsd = { num: 0n, den: 1n };
export const MAX_EXACT_DECIMALS = 12;

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = absBigInt(a);
  let y = absBigInt(b);
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export function normalizeRational(num: bigint, den: bigint): RationalUsd {
  if (den === 0n) {
    throw new Error('Division by zero in rational money arithmetic');
  }
  if (num === 0n) {
    return ZERO_USD;
  }
  let signedNum = num;
  let signedDen = den;
  if (signedDen < 0n) {
    signedNum = -signedNum;
    signedDen = -signedDen;
  }
  const divisor = gcd(signedNum, signedDen);
  return {
    num: signedNum / divisor,
    den: signedDen / divisor,
  };
}

export function decimalStringFromNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new Error(`Expected finite number for decimal conversion, received ${String(value)}`);
  }
  if (value === 0) {
    return '0';
  }
  const raw = value.toString();
  if (!/[eE]/.test(raw)) {
    return raw;
  }
  const match = /^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(raw);
  if (!match) {
    throw new Error(`Unable to normalize number string '${raw}'`);
  }
  const sign = match[1] === '-' ? '-' : '';
  const intDigits = match[2] ?? '';
  const fracDigits = match[3] ?? '';
  const exp = Number.parseInt(match[4] ?? '0', 10);
  const allDigits = intDigits + fracDigits;
  const decimalPos = intDigits.length + exp;

  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${allDigits}`;
  }
  if (decimalPos >= allDigits.length) {
    return `${sign}${allDigits}${'0'.repeat(decimalPos - allDigits.length)}`;
  }
  return `${sign}${allDigits.slice(0, decimalPos)}.${allDigits.slice(decimalPos)}`;
}

export function rationalFromDecimal(decimalStr: string): RationalUsd {
  const trimmed = decimalStr.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid decimal money string '${decimalStr}'`);
  }
  const negative = match[1] === '-';
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';
  const combined = `${negative ? '-' : ''}${intPart}${fracPart}`;
  const num = BigInt(combined);
  const den = 10n ** BigInt(fracPart.length);
  return normalizeRational(num, den);
}

export function rationalFromNumber(value: number): RationalUsd {
  return rationalFromDecimal(decimalStringFromNumber(value));
}

export function addRational(a: RationalUsd, b: RationalUsd): RationalUsd {
  return normalizeRational(a.num * b.den + b.num * a.den, a.den * b.den);
}

export function subRational(a: RationalUsd, b: RationalUsd): RationalUsd {
  return normalizeRational(a.num * b.den - b.num * a.den, a.den * b.den);
}

export function mulRational(a: RationalUsd, b: RationalUsd): RationalUsd {
  return normalizeRational(a.num * b.num, a.den * b.den);
}

export function divRational(a: RationalUsd, b: RationalUsd): RationalUsd {
  if (b.num === 0n) {
    throw new Error('Division by zero in rational money division');
  }
  return normalizeRational(a.num * b.den, a.den * b.num);
}

export function compareRational(a: RationalUsd, b: RationalUsd): -1 | 0 | 1 {
  const left = a.num * b.den;
  const right = b.num * a.den;
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export function minRational(a: RationalUsd, b: RationalUsd): RationalUsd {
  return compareRational(a, b) <= 0 ? a : b;
}

export function maxRational(a: RationalUsd, b: RationalUsd): RationalUsd {
  return compareRational(a, b) >= 0 ? a : b;
}

export function roundHalfUpToScaledBigInt(value: RationalUsd, decimals: number): bigint {
  if (decimals < 0 || !Number.isInteger(decimals)) {
    throw new Error(`Invalid decimal scale: ${decimals}`);
  }
  const scale = 10n ** BigInt(decimals);
  const negative = value.num < 0n;
  const absScaledNum = absBigInt(value.num) * scale;
  const quotient = absScaledNum / value.den;
  const remainder = absScaledNum % value.den;
  const roundedAbs = remainder * 2n >= value.den ? quotient + 1n : quotient;
  if (roundedAbs === 0n) {
    return 0n;
  }
  return negative ? -roundedAbs : roundedAbs;
}

export function formatScaledBigInt(scaled: bigint, decimals: number): string {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  if (decimals === 0) {
    return `${negative ? '-' : ''}${abs.toString()}`;
  }
  const raw = abs.toString().padStart(decimals + 1, '0');
  const splitIdx = raw.length - decimals;
  const intPart = raw.slice(0, splitIdx);
  const fracPart = raw.slice(splitIdx);
  return `${negative ? '-' : ''}${intPart}.${fracPart}`;
}

export function formatExactDecimal(value: RationalUsd, maxDecimals = MAX_EXACT_DECIMALS): string {
  const scaled = roundHalfUpToScaledBigInt(value, maxDecimals);
  const full = formatScaledBigInt(scaled, maxDecimals);
  const dotIdx = full.indexOf('.');
  if (dotIdx === -1) {
    return full;
  }
  const intWithSign = full.slice(0, dotIdx);
  let frac = full.slice(dotIdx + 1);
  while (frac.length > 2 && frac.endsWith('0')) {
    frac = frac.slice(0, -1);
  }
  return `${intWithSign}.${frac}`;
}

export function toMoney(value: RationalUsd): Money {
  const cents = roundHalfUpToScaledBigInt(value, 2);
  if (cents < BigInt(Number.MIN_SAFE_INTEGER) || cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Money amount exceeds safe integer cent bounds');
  }
  return {
    currency: 'USD',
    exactUsd: formatExactDecimal(value, MAX_EXACT_DECIMALS),
    displayUsd: formatScaledBigInt(cents, 2),
    roundedCents: Number(cents),
    roundingMode: 'HALF_UP',
  };
}
