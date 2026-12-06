import type { MessageStandIn, ServiceEvent, TenantKind, VehicleKind } from "@/generated/prisma/client";
import type { MessageKindName, MessageModeName } from "@/lib/member-messages";

/** Types more than one accessor shares. An accessor's own types live beside it. */

export type MessageSetup = {
  mode: MessageModeName;
  reminderDay: number;
  howToPay: string | null;
  holdDaysAfterClaim: number;
  /** When the owner switched SMS receipts to members on; null while off. LIVE parlours only. */
  smsReceiptsOnAt: Date | null;
  /** Only the kinds a person has saved wording for. */
  templates: Partial<Record<MessageKindName, { id: string; body: string; approvedAt: Date }>>;
  /** Active stand-ins, in the order they were added. */
  standIns: MessageStandIn[];
  /** The name a message is signed with: the letterhead, or the parlour's name. */
  parlourName: string;
  /** A DEMO parlour can demonstrate and can never go live. */
  demoParlour: boolean;
  /** Of those, a trial: the page calls it a trial parlour, as the banner does. */
  trialParlour: boolean;
  /**
   * Whether the member app is open here: a DEMO parlour in demonstration
   * mode, asked of the database (app_member_app_open), which refuses an
   * inbox item anywhere else.
   */
  appOpen: boolean;
  /** Phones in this parlour that allow notifications now, counted after the ones past their time are ended. */
  appPermissions: { live: number };
};

export type AssignedPerson = { id: string; name: string };

export type AssignedVehicle = { id: string; name: string; kind: VehicleKind };

/** A service with the named person and vehicle the day list clashes on. */
export type ScheduledService = ServiceEvent & {
  assignedStaff: AssignedPerson | null;
  assignedVehicle: AssignedVehicle | null;
};

/** The parlour's kind and, in a trial, its last day as "YYYY-MM-DD". */
export type ParlourKind = { kind: TenantKind | null; trialEndsOn: string | null };
