import "server-only";
import { isValidObjectId } from "mongoose";
import { connectDB } from "../db";
import { CATALOG_GAMES } from "../games-catalog";
import { Game, PricingPlan, Promotion, type IExperience, type IGame, type IPricingPlan, type IPromotion } from "../models";
import { HttpError } from "../security";
import { DEFAULT_PRICING_PLANS } from "../defaults";
import { weekdayOf } from "../utils";
import type { BookingSettings } from "./availability";

export type Quote = {
  unitPriceCents: number;
  priceTbc: boolean;
  unit: "person" | "session";
  durationMin: number;
  minPlayers: number;
  maxPlayers: number;
  subtotalCents: number;
  discountCents: number;
  feeCents: number;
  taxCents: number;
  taxRatePercent: number;
  taxLabel: string;
  totalCents: number;
  promotions: { slug: string; title: string; discountCents: number }[];
  promoMessage?: string;
  planId?: string;
  game?: { slug: string; name: string };
};

export async function resolveOffering(exp: IExperience, gameSlug?: string, planId?: string, date?: string) {
  await connectDB();
  let game: (Partial<IGame> & Pick<IGame, "slug" | "name" | "experience">) | null = null;
  if (gameSlug) {
    game = await Game.findOne({ slug: gameSlug, status: "published" }).lean();
    if (!game && (await Game.estimatedDocumentCount()) === 0) game = CATALOG_GAMES.find((g) => g.slug === gameSlug) ?? null;
    if (!game) throw new HttpError(404, "This game is not available.");
    if (game.experience !== exp.slug) throw new HttpError(400, "This game is not played in the selected experience.");
  }
  type Plan = Pick<IPricingPlan, "durationMin" | "priceCents" | "unit" | "minPlayers" | "maxPlayers" | "days"> & { _id: unknown };
  const useDefaults = (await PricingPlan.estimatedDocumentCount()) === 0;
  const all: Plan[] = useDefaults
    ? DEFAULT_PRICING_PLANS.filter((p) => p.experience === exp.slug)
    : await PricingPlan.find({ experience: exp.slug, active: true }).sort({ sortOrder: 1 }).lean();
  const weekday = date ? weekdayOf(date) : null;
  const fitsDay = (p: Plan) => !p.days?.length || weekday == null || p.days.includes(weekday);
  let plan: Plan | null = null;
  if (planId) {
    if (!useDefaults && !isValidObjectId(planId)) throw new HttpError(400, "Invalid pricing option.");
    plan = all.find((p) => String(p._id) === planId) ?? null;
    if (!plan) throw new HttpError(404, "This pricing option is no longer available.");
    // A day-specific price picked for another day: use that day's price instead.
    if (!fitsDay(plan)) plan = all.find((p) => fitsDay(p) && p.durationMin === plan!.durationMin) ?? plan;
  }
  if (!plan && !(game?.priceCents != null)) {
    const standard = useDefaults ? all : await PricingPlan.find({ experience: exp.slug, active: true, kind: "standard" }).sort({ sortOrder: 1 }).lean();
    plan = standard.find(fitsDay) ?? null;
  }

  // No published price yet: the booking is taken as a request and staff confirm the price.
  const listed = game?.priceCents ?? plan?.priceCents;
  const priceTbc = listed == null;
  const unitPriceCents = listed ?? 0;
  const unit: "person" | "session" = game?.priceCents != null ? "person" : (plan?.unit ?? "person");
  const durationMin = game?.durationMin ?? plan?.durationMin ?? exp.defaultDurationMin;
  const minPlayers = Math.max(exp.minPlayers, game?.minPlayers ?? 1, plan?.minPlayers ?? 1);
  const maxPlayers = Math.min(exp.maxPlayers, game?.maxPlayers ?? Infinity, plan?.maxPlayers ?? Infinity);
  return { game, plan, unitPriceCents, priceTbc, unit, durationMin, minPlayers, maxPlayers };
}

function promoDiscount(p: IPromotion, ctx: { unitPriceCents: number; unit: string; players: number; subtotal: number; isBirthday: boolean }) {
  switch (p.type) {
    case "percent":
      return Math.round((ctx.subtotal * Math.min(100, Math.max(0, p.percentOff ?? 0))) / 100);
    case "fixed":
      return Math.max(0, p.amountOffCents ?? 0);
    case "buy_x_get_y": {
      if (ctx.unit !== "person") return 0;
      const buy = p.buyQty ?? 0;
      const free = p.freeQty ?? 0;
      if (buy < 1 || free < 1) return 0;
      const groups = Math.floor(ctx.players / (buy + free));
      return groups * free * ctx.unitPriceCents;
    }
    case "birthday_free":
      return ctx.isBirthday && ctx.unit === "person" ? ctx.unitPriceCents : 0;
    default:
      return 0;
  }
}

/** Server-side price calculation. Never trust totals sent by the browser. */
export async function buildQuote(opts: {
  exp: IExperience;
  settings: BookingSettings;
  players: number;
  gameSlug?: string;
  planId?: string;
  isBirthday?: boolean;
  promoCode?: string;
  date?: string;
}): Promise<Quote> {
  const { exp, settings, players } = opts;
  const o = await resolveOffering(exp, opts.gameSlug, opts.planId, opts.date);
  if (players < o.minPlayers) throw new HttpError(400, `This option requires at least ${o.minPlayers} player(s).`);
  if (players > o.maxPlayers) throw new HttpError(400, `This option allows up to ${o.maxPlayers} player(s).`);

  const subtotal = o.unit === "person" ? o.unitPriceCents * players : o.unitPriceCents;
  const now = new Date();
  const code = opts.promoCode?.trim().toUpperCase() || undefined;
  const candidates = await Promotion.find({
    active: true,
    configured: true,
    $and: [
      { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
      { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] },
      { $or: [{ autoApply: true }, ...(code ? [{ code }] : [])] },
    ],
  }).lean();

  let promoMessage: string | undefined;
  if (code && !candidates.some((c) => c.code === code)) promoMessage = "That promo code is not valid or has expired.";

  const ctx = { unitPriceCents: o.unitPriceCents, unit: o.unit, players, subtotal, isBirthday: !!opts.isBirthday };
  const eligible = candidates
    .filter((p) => (p.maxRedemptions == null || p.redemptions < p.maxRedemptions))
    .filter((p) => !p.appliesTo?.length || p.appliesTo.includes(exp.slug))
    .filter((p) => !(p.excludePrivateEvents && exp.isPrivateEvent))
    .filter((p) => !p.minPlayers || players >= p.minPlayers)
    .map((p) => ({ p, amount: promoDiscount(p, ctx) }))
    .filter((x) => x.amount > 0);

  if (code && !promoMessage && !eligible.some((x) => x.p.code === code)) {
    promoMessage = "That promo code does not apply to this booking.";
  }

  let applied: typeof eligible = [];
  if (eligible.length) {
    const stackable = eligible.filter((x) => x.p.stackable);
    const best = [...eligible].sort((a, b) => b.amount - a.amount)[0];
    const stackTotal = stackable.reduce((s, x) => s + x.amount, 0);
    applied = stackable.length > 1 && stackTotal > best.amount ? stackable : [best];
  }

  const discount = Math.min(subtotal, applied.reduce((s, x) => s + x.amount, 0));
  const fee = o.priceTbc ? 0 : settings.bookingFeeCents || 0;
  const taxable = subtotal - discount + fee;
  const tax = Math.round((taxable * (settings.taxRatePercent || 0)) / 100);

  return {
    unitPriceCents: o.unitPriceCents,
    priceTbc: o.priceTbc,
    unit: o.unit,
    durationMin: o.durationMin,
    minPlayers: o.minPlayers,
    maxPlayers: o.maxPlayers,
    subtotalCents: subtotal,
    discountCents: discount,
    feeCents: fee,
    taxCents: tax,
    taxRatePercent: settings.taxRatePercent || 0,
    taxLabel: settings.taxLabel || "Taxes",
    totalCents: taxable + tax,
    promotions: applied.map((x) => ({ slug: x.p.slug, title: x.p.title, discountCents: x.amount })),
    promoMessage,
    planId: o.plan ? String(o.plan._id) : undefined,
    game: o.game ? { slug: o.game.slug, name: o.game.name } : undefined,
  };
}
