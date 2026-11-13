import { Prisma, type KnownPlace, type PlaceSource } from "@/generated/prisma/client";
import { parlourDayBounds, parlourDayOf } from "@/lib/parlour-time";
import { Refusal } from "@/lib/refusal";
import type { PlaceFound } from "@/lib/routing/place-lookup";
import { PLACE_NAME_MOST, placeKey, pointProblem, type Point } from "@/lib/routing/places";
import type { Actor } from "../actor";
import { COLLECTION_ROLES } from "../authorize";
import type { TenantClient } from "../tenant-context";
import { assertRole, record, type AccessContext } from "./audit";

/**
 * Where the places a parlour collects from are, for a proposed order of
 * the open run (src/lib/routing, migration 20261029090000). Drivers may
 * place them as the office may: they know where the gate is.
 */
export type PlacesDal = {
  /**
   * The kept points for these places as written, and the parlour's own
   * place: its letterhead address, when it has one, placed or not.
   */
  forRun(names: readonly string[]): Promise<RunPlaces>;
  /** Places a place from typed coordinates. Placing it again corrects it. */
  set(input: { name: string; latitude: number; longitude: number }): Promise<KnownPlaceView>;
  /**
   * Before a place's words are sent to the lookup service: refuses past
   * the parlour's daily limit, and records the sending as an EXPORT
   * (never the words). Gives the parlour's point, which the search
   * prefers matches near.
   */
  allowLookup(name: string, dailyLimit: number): Promise<{ near: Point | null }>;
  /** Keeps what a lookup found, with what the service said it matched. */
  keepLookedUp(input: PlaceFound & { name: string }): Promise<KnownPlaceView>;
};

/** A place as the pages read it: its point, how it was placed, and what a lookup matched. */
export type KnownPlaceView = {
  name: string;
  point: Point;
  source: PlaceSource;
  matchedAs: string | null;
  setAt: Date;
};

export type RunPlaces = {
  /** The parlour's letterhead address, where the run starts and ends, or null with no letterhead. */
  parlour: { name: string; place: KnownPlaceView | null } | null;
  /** Kept places, by placeKey. */
  places: Record<string, KnownPlaceView>;
};

function knownPlaceView(row: KnownPlace): KnownPlaceView {
  return {
    name: row.name,
    point: { latitude: row.latitude.toNumber(), longitude: row.longitude.toNumber() },
    source: row.source,
    matchedAs: row.matchedAs,
    setAt: row.setAt,
  };
}

function placeName(name: string): string {
  const tidy = name.trim().replace(/\s+/g, " ");
  if (!tidy || tidy.length > PLACE_NAME_MOST) {
    throw new Refusal(`A place is named in words, at most ${PLACE_NAME_MOST} characters, as it is written on the collection.`);
  }
  return tidy;
}

/** One row per place: the first placing makes it, a later one corrects it. The trail says which, and how. */
async function keepPlace(
  tx: TenantClient,
  actor: Actor,
  context: AccessContext,
  input: { name: string; latitude: number; longitude: number; source: PlaceSource; matchedAs: string | null },
): Promise<KnownPlaceView> {
  const key = placeKey(input.name);
  const existing = await tx.knownPlace.findUnique({
    where: { tenantId_placeKey: { tenantId: actor.tenantId, placeKey: key } },
    select: { id: true },
  });
  const point = {
    latitude: new Prisma.Decimal(input.latitude.toFixed(6)),
    longitude: new Prisma.Decimal(input.longitude.toFixed(6)),
    source: input.source,
    matchedAs: input.matchedAs,
    setByUserId: actor.userId,
  };
  const row = existing
    ? await tx.knownPlace.update({ where: { id: existing.id }, data: { ...point, setAt: new Date() } })
    : await tx.knownPlace.create({ data: { tenantId: actor.tenantId, placeKey: key, name: input.name, ...point } });
  await record(tx, actor, context, existing ? "UPDATE" : "CREATE", "KnownPlace", row.id, { source: input.source });
  return knownPlaceView(row);
}

export function makePlacesDal(tx: TenantClient, actor: Actor, context: AccessContext): PlacesDal {
  return {
    async forRun(names) {
      await assertRole(actor, context, COLLECTION_ROLES, "KnownPlace");
      const branding = await tx.tenantBranding.findUnique({
        where: { tenantId: actor.tenantId },
        select: { address: true },
      });
      const parlourName = branding?.address.trim() || null;
      const keys = [...new Set([...names, ...(parlourName ? [parlourName] : [])].map(placeKey).filter(Boolean))];
      const rows = keys.length > 0 ? await tx.knownPlace.findMany({ where: { placeKey: { in: keys } } }) : [];
      await record(tx, actor, context, "READ", "KnownPlace", null, { count: rows.length });
      const places: Record<string, KnownPlaceView> = {};
      for (const row of rows) places[row.placeKey] = knownPlaceView(row);
      return {
        parlour: parlourName ? { name: parlourName, place: places[placeKey(parlourName)] ?? null } : null,
        places,
      };
    },
    async set(input) {
      await assertRole(actor, context, COLLECTION_ROLES, "KnownPlace");
      const name = placeName(input.name);
      const problem = pointProblem({ latitude: input.latitude, longitude: input.longitude });
      if (problem) throw new Refusal(problem);
      return keepPlace(tx, actor, context, { name, latitude: input.latitude, longitude: input.longitude, source: "TYPED", matchedAs: null });
    },
    async allowLookup(name, dailyLimit) {
      await assertRole(actor, context, COLLECTION_ROLES, "KnownPlace");
      placeName(name);
      const today = parlourDayBounds(parlourDayOf(new Date()));
      const sent = await tx.auditLog.count({
        where: { action: "EXPORT", entity: "KnownPlace", at: { gte: today?.start } },
      });
      if (sent >= dailyLimit) {
        throw new Refusal(
          `This parlour has looked up ${dailyLimit} places today, which is its limit. Paste the coordinates from a map instead.`,
        );
      }
      // Recorded before anything is sent, and committed with this
      // transaction: the words leave the building whatever comes back.
      await record(tx, actor, context, "EXPORT", "KnownPlace", null, { lookup: true });
      const branding = await tx.tenantBranding.findUnique({
        where: { tenantId: actor.tenantId },
        select: { address: true },
      });
      const home = branding?.address.trim()
        ? await tx.knownPlace.findUnique({
            where: { tenantId_placeKey: { tenantId: actor.tenantId, placeKey: placeKey(branding.address) } },
          })
        : null;
      return { near: home ? { latitude: home.latitude.toNumber(), longitude: home.longitude.toNumber() } : null };
    },
    async keepLookedUp(input) {
      await assertRole(actor, context, COLLECTION_ROLES, "KnownPlace");
      const name = placeName(input.name);
      const problem = pointProblem(input);
      if (problem) throw new Refusal("The place lookup matched somewhere outside southern Africa. Paste the coordinates from a map instead.");
      const matchedAs = input.matchedAs.trim().slice(0, 300) || name;
      return keepPlace(tx, actor, context, { name, latitude: input.latitude, longitude: input.longitude, source: "LOOKED_UP", matchedAs });
    },
  };
}
