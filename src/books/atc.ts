// Copied from the web app (src/lib/atc.ts) by scripts/sync-books.mjs — edit it there, not here.
/*
 * The alphanumeric tax codes (ATCs) for expanded withholding (Technical Design
 * §6). One editable table, kept as the synced meta record "atc-table": code,
 * description, payee (WC = corporation, WI = individual) and rate. Until the
 * owner edits it, the table below is used. Bill lines (T16) pick a code from
 * it, and EWT is computed from that code's rate.
 *
 * Rates follow RR 2-98 as amended (RR 11-2018). WI010/WI011 and WC010/WC011
 * are the professional-fee rates by the payee's gross income threshold.
 */

import * as books from "@/books/store";
import { Rec, queuePush, stampChanged } from "@/books/sync";
import type { PayeeType } from "@/books/suppliers";

export type AtcEntry = {
  code: string;
  description: string;
  /** Corporation (WC) or individual (WI) payee. */
  payee: PayeeType;
  /** Percent, e.g. 5 for 5%. */
  rate: number;
};

export const ATC_ID = "atc-table";
const META_KEY = "ath:meta";

export const DEFAULT_ATC: AtcEntry[] = [
  { code: "WC100", description: "Rentals — real and personal property", payee: "corporation", rate: 5 },
  { code: "WI100", description: "Rentals — real and personal property", payee: "individual", rate: 5 },
  { code: "WI010", description: "Professional fees — individual, gross income ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI011", description: "Professional fees — individual, gross income over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WC010", description: "Professional fees — juridical, gross income ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC011", description: "Professional fees — juridical, gross income over ₱720,000", payee: "corporation", rate: 15 },
  { code: "WC158", description: "Goods from regular suppliers (top withholding agent)", payee: "corporation", rate: 1 },
  { code: "WI158", description: "Goods from regular suppliers (top withholding agent)", payee: "individual", rate: 1 },
  { code: "WC160", description: "Services from regular suppliers (top withholding agent)", payee: "corporation", rate: 2 },
  { code: "WI160", description: "Services from regular suppliers (top withholding agent)", payee: "individual", rate: 2 },
];

/*
 * Every expanded-withholding ATC in force since 1 January 2018 (TRAIN, RR 11-2018;
 * codes as listed for RMO 38-2018). The owner's table above is the shortlist
 * offered first; any code here can still be picked, and its rate is read from
 * here when the table doesn't have it. Credit-card codes are left out: their
 * listing is ambiguous. Check a code against the BIR list before first use.
 */
export const BIR_ATC: AtcEntry[] = [
  { code: "WC010", description: "Professional fees — juridical, gross income ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC011", description: "Professional fees — juridical, gross income over ₱720,000", payee: "corporation", rate: 15 },
  { code: "WC020", description: "Professional entertainers — juridical, ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC021", description: "Professional entertainers — juridical, over ₱720,000", payee: "corporation", rate: 15 },
  { code: "WC030", description: "Professional athletes — juridical, ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC031", description: "Professional athletes — juridical, over ₱720,000", payee: "corporation", rate: 15 },
  { code: "WC040", description: "Movie, stage, radio, TV and musical directors/producers — juridical, ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC041", description: "Movie, stage, radio, TV and musical directors/producers — juridical, over ₱720,000", payee: "corporation", rate: 15 },
  { code: "WC050", description: "Management and technical consultants — juridical, ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC051", description: "Management and technical consultants — juridical, over ₱720,000", payee: "corporation", rate: 15 },
  { code: "WC060", description: "Business and bookkeeping agents — juridical, ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC061", description: "Business and bookkeeping agents — juridical, over ₱720,000", payee: "corporation", rate: 15 },
  { code: "WC070", description: "Insurance agents and adjusters — juridical, ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC080", description: "Other talent fees — juridical, ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC081", description: "Other talent fees — juridical, over ₱720,000", payee: "corporation", rate: 15 },
  { code: "WC100", description: "Rentals — real and personal property, poles, satellites, billboards", payee: "corporation", rate: 5 },
  { code: "WC110", description: "Cinematographic film rentals", payee: "corporation", rate: 5 },
  { code: "WC120", description: "Contractors — general, building, engineering, labor, other services", payee: "corporation", rate: 2 },
  { code: "WC139", description: "Commissions of brokers and agents — juridical, ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC140", description: "Commissions of brokers and agents — juridical, over ₱720,000", payee: "corporation", rate: 15 },
  { code: "WC150", description: "Medical practitioners' fees via hospitals/HMOs — juridical, over ₱720,000", payee: "corporation", rate: 15 },
  { code: "WC151", description: "Medical practitioners' fees via hospitals/HMOs — juridical, ₱720,000 or less", payee: "corporation", rate: 10 },
  { code: "WC157", description: "Payments by government to local suppliers of services", payee: "corporation", rate: 2 },
  { code: "WC158", description: "Goods from regular suppliers (top withholding agent)", payee: "corporation", rate: 1 },
  { code: "WC160", description: "Services from regular suppliers (top withholding agent)", payee: "corporation", rate: 2 },
  { code: "WC515", description: "Commissions of sales representatives and marketing agents — gross ₱3M or less", payee: "corporation", rate: 5 },
  { code: "WC516", description: "Commissions of sales representatives and marketing agents — over ₱3M or VAT-registered", payee: "corporation", rate: 10 },
  { code: "WC535", description: "Payments by pre-need companies to funeral parlors", payee: "corporation", rate: 1 },
  { code: "WC540", description: "Tolling fees paid to refineries", payee: "corporation", rate: 5 },
  { code: "WC610", description: "Agricultural products, over ₱300,000 a year from one supplier", payee: "corporation", rate: 1 },
  { code: "WC630", description: "Minerals and quarry resources (except purchases by the BSP)", payee: "corporation", rate: 5 },
  { code: "WC632", description: "Gold purchased by the BSP from small-scale miners", payee: "corporation", rate: 1 },
  { code: "WC640", description: "Payments by government to local suppliers of goods", payee: "corporation", rate: 1 },
  { code: "WC650", description: "MERALCO refunds — active contracts", payee: "corporation", rate: 15 },
  { code: "WC651", description: "MERALCO refunds — terminated contracts", payee: "corporation", rate: 15 },
  { code: "WC660", description: "MERALCO meter-deposit interest — residential/general service over 200 kWh", payee: "corporation", rate: 10 },
  { code: "WC661", description: "MERALCO meter-deposit interest — non-residential over 200 kWh", payee: "corporation", rate: 10 },
  { code: "WC662", description: "Other distribution utilities' meter-deposit interest — residential over 200 kWh", payee: "corporation", rate: 10 },
  { code: "WC663", description: "Other distribution utilities' meter-deposit interest — non-residential over 200 kWh", payee: "corporation", rate: 10 },
  { code: "WC680", description: "Purchases and contributions of political parties and candidates", payee: "corporation", rate: 5 },
  { code: "WC690", description: "Income payments received by a REIT", payee: "corporation", rate: 1 },
  { code: "WC710", description: "Interest on other debt instruments not deposit substitutes", payee: "corporation", rate: 15 },
  { code: "WC720", description: "Locally produced raw sugar", payee: "corporation", rate: 1 },
  { code: "WI010", description: "Professional fees — individual, gross income ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI011", description: "Professional fees — individual, gross income over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI020", description: "Professional entertainers — individual, ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI021", description: "Professional entertainers — individual, over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI030", description: "Professional athletes — individual, ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI031", description: "Professional athletes — individual, over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI040", description: "Movie, stage, radio, TV and musical directors/producers — individual, ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI041", description: "Movie, stage, radio, TV and musical directors/producers — individual, over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI050", description: "Management and technical consultants — individual, ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI051", description: "Management and technical consultants — individual, over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI060", description: "Business and bookkeeping agents — individual, ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI061", description: "Business and bookkeeping agents — individual, over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI070", description: "Insurance agents and adjusters — individual, ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI071", description: "Insurance agents and adjusters — individual, over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI080", description: "Other talent fees — individual, ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI081", description: "Other talent fees — individual, over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI090", description: "Directors' fees (not employees) — ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI091", description: "Directors' fees (not employees) — over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI100", description: "Rentals — real and personal property, poles, satellites, billboards", payee: "individual", rate: 5 },
  { code: "WI110", description: "Cinematographic film rentals", payee: "individual", rate: 5 },
  { code: "WI120", description: "Contractors — general, building, engineering, labor, other services", payee: "individual", rate: 2 },
  { code: "WI130", description: "Income distributed to beneficiaries of estates and trusts", payee: "individual", rate: 15 },
  { code: "WI139", description: "Commissions of brokers and agents — individual, ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI140", description: "Commissions of brokers and agents — individual, over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI150", description: "Medical practitioners' fees via hospitals/HMOs — over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI151", description: "Medical practitioners' fees via hospitals/HMOs — ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI152", description: "Payments by a general professional partnership to partners — ₱720,000 or less", payee: "individual", rate: 10 },
  { code: "WI153", description: "Payments by a general professional partnership to partners — over ₱720,000", payee: "individual", rate: 15 },
  { code: "WI157", description: "Payments by government to local suppliers of services", payee: "individual", rate: 2 },
  { code: "WI158", description: "Goods from regular suppliers (top withholding agent)", payee: "individual", rate: 1 },
  { code: "WI159", description: "Overtime paid by importers, shipping and airlines to government personnel", payee: "individual", rate: 15 },
  { code: "WI160", description: "Services from regular suppliers (top withholding agent)", payee: "individual", rate: 2 },
  { code: "WI515", description: "Commissions of sales representatives and marketing agents — gross ₱3M or less", payee: "individual", rate: 5 },
  { code: "WI516", description: "Commissions of sales representatives and marketing agents — over ₱3M or VAT-registered", payee: "individual", rate: 10 },
  { code: "WI530", description: "Gross payments to embalmers by funeral parlors", payee: "individual", rate: 1 },
  { code: "WI535", description: "Payments by pre-need companies to funeral parlors", payee: "individual", rate: 1 },
  { code: "WI540", description: "Tolling fees paid to refineries", payee: "individual", rate: 5 },
  { code: "WI610", description: "Agricultural products, over ₱300,000 a year from one supplier", payee: "individual", rate: 1 },
  { code: "WI630", description: "Minerals and quarry resources (except purchases by the BSP)", payee: "individual", rate: 5 },
  { code: "WI632", description: "Gold purchased by the BSP from small-scale miners", payee: "individual", rate: 1 },
  { code: "WI640", description: "Payments by government to local suppliers of goods", payee: "individual", rate: 1 },
  { code: "WI650", description: "MERALCO refunds — active contracts", payee: "individual", rate: 15 },
  { code: "WI651", description: "MERALCO refunds — terminated contracts", payee: "individual", rate: 15 },
  { code: "WI660", description: "MERALCO meter-deposit interest — residential/general service over 200 kWh", payee: "individual", rate: 10 },
  { code: "WI661", description: "MERALCO meter-deposit interest — non-residential over 200 kWh", payee: "individual", rate: 10 },
  { code: "WI662", description: "Other distribution utilities' meter-deposit interest — residential over 200 kWh", payee: "individual", rate: 10 },
  { code: "WI663", description: "Other distribution utilities' meter-deposit interest — non-residential over 200 kWh", payee: "individual", rate: 10 },
  { code: "WI680", description: "Purchases and contributions of political parties and candidates", payee: "individual", rate: 5 },
  { code: "WI710", description: "Interest on other debt instruments not deposit substitutes", payee: "individual", rate: 15 },
];

function readMeta(): Rec[] {
  try {
    const v = JSON.parse(books.getItem(META_KEY) || "[]");
    return Array.isArray(v) ? (v as Rec[]) : [];
  } catch {
    return [];
  }
}

/** The table in use: the saved one, or the defaults. */
export function loadAtcTable(): AtcEntry[] {
  if (typeof window === "undefined") return DEFAULT_ATC;
  const rec = readMeta().find((r) => r?.id === ATC_ID) as (Rec & { rows?: AtcEntry[] }) | undefined;
  return Array.isArray(rec?.rows) && rec.rows.length ? rec.rows : DEFAULT_ATC;
}

export const isCustomTable = () => readMeta().some((r) => r?.id === ATC_ID);

export const normAtc = (s: string) => s.trim().toUpperCase().replace(/\s+/g, "");

/** Problems with a table about to be saved, or null when it's fine. */
export function atcTableError(rows: AtcEntry[]): string | null {
  if (!rows.length) return "Keep at least one tax code.";
  const seen = new Set<string>();
  for (const r of rows) {
    const c = normAtc(r.code);
    if (!/^W[CI]\d{3}$/.test(c)) return `"${r.code || "(blank)"}" isn't an expanded withholding code — they look like WC158 or WI010.`;
    if (seen.has(c)) return `${c} is listed twice.`;
    seen.add(c);
    if (!(r.rate > 0 && r.rate <= 32)) return `${c}: the rate should be between 0 and 32%.`;
    if ((c[1] === "C") !== (r.payee === "corporation")) return `${c}: WC codes are for corporations, WI codes for individuals.`;
  }
  return null;
}

export function saveAtcTable(rows: AtcEntry[]) {
  const clean = rows.map((r) => ({ code: normAtc(r.code), description: r.description.trim(), payee: r.payee, rate: Math.round(Number(r.rate) * 100) / 100 }));
  const others = readMeta().filter((r) => r?.id !== ATC_ID);
  const stamped = stampChanged("meta", [...others, { id: ATC_ID, rows: clean } as unknown as Rec]);
  books.setItem(META_KEY, JSON.stringify(stamped));
  queuePush("meta", stamped);
}

/** Back to the defaults (the saved table is removed). */
export function resetAtcTable() {
  const stamped = stampChanged("meta", readMeta().filter((r) => r?.id !== ATC_ID));
  books.setItem(META_KEY, JSON.stringify(stamped));
  queuePush("meta", stamped);
}

/** A code's entry: from the owner's table, else from the full BIR list. */
export function atcByCode(code: string | undefined, table = loadAtcTable()): AtcEntry | undefined {
  if (!code) return undefined;
  const c = normAtc(code);
  return table.find((r) => r.code === c) ?? BIR_ATC.find((r) => r.code === c);
}

/**
 * The codes to offer for a payee: the owner's shortlist first, then every other
 * BIR code, so a rare one (WI120 contractors, WC640 government goods) is a search
 * away. "any" offers both payee types (a customer's code).
 */
export function atcChoices(payee: PayeeType | undefined | "any", table = loadAtcTable()): AtcEntry[] {
  const fits = (r: AtcEntry) => payee === "any" || r.payee === (payee ?? "corporation");
  const mine = table.filter(fits);
  const have = new Set(mine.map((r) => r.code));
  return [...mine, ...BIR_ATC.filter((r) => fits(r) && !have.has(r.code))];
}

/** "WC100 · 5% · Rentals …": the label a picker shows, so typing "rent" or "WC1" finds it. */
export const atcLabel = (c: AtcEntry) => `${c.code} · ${c.rate}% · ${c.description}`;

/** The codes that fit a payee: WC for corporations, WI for individuals. */
export const atcsFor = (payee: PayeeType | undefined, table = loadAtcTable()) => table.filter((r) => r.payee === (payee ?? "corporation"));

/*
 * Bills saved before ATCs were stored carry only a rate. They are read with
 * the code the app used to print for that rate and payee, until edited.
 */
const LEGACY_ORDER = ["158", "160", "100", "010", "011"];
export function legacyAtc(rate: number, payee: PayeeType | undefined, table = loadAtcTable()): AtcEntry | undefined {
  const pct = Math.round((Number(rate) || 0) * 10000) / 100;
  const pre = (payee ?? "corporation") === "individual" ? "WI" : "WC";
  const fits = table.filter((r) => r.code.startsWith(pre) && Math.abs(r.rate - pct) < 0.001);
  return LEGACY_ORDER.map((n) => fits.find((r) => r.code === pre + n)).find(Boolean) ?? fits[0];
}

/** Goods or services, by the top-withholding-agent codes; null for any other code. */
export const atcNature = (code: string | undefined): "goods" | "services" | null => (/^W[CI]158$/.test(code ?? "") ? "goods" : /^W[CI]160$/.test(code ?? "") ? "services" : null);
