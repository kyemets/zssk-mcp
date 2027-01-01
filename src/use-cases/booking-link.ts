import type { Agency } from "../entities/agency.js";
import type { Moment } from "./service-calendar.js";

// Portal URLs per operator. Query params are best-effort — each booking
// site may ignore unknown keys and just land the user on the pre-filled
// search page, or on the root. The link is a deep-link *hint*, not a
// contract. Callers are told so once, where the link is described, not in
// every link: the same sentence in each train was a sixth of an answer.
export type BookingLink = Readonly<{
  provider: string;
  url: string;
}>;

// A booking site is asked for the day and hour the train really leaves: a
// departure written 27:10 is 03:10 on the day after the searched date.
export function buildBookingLink(
  agency: Agency | undefined,
  journey: Readonly<{
    from: string;
    to: string;
    leaves: Moment;
  }>,
): BookingLink {
  const qs = new URLSearchParams({
    from: journey.from,
    to: journey.to,
    date: journey.leaves.isoDate,
    time: journey.leaves.clock,
  }).toString();

  const agencyId = agency?.agencyId ?? "";
  if (agencyId === "1") {
    return {
      provider: "RegioJet",
      url: `https://www.regiojet.com/?${qs}`,
    };
  }
  if (agencyId === "2" || agencyId === "4") {
    return {
      provider: "Leo Express",
      url: `https://www.leoexpress.com/?${qs}`,
    };
  }
  // ZSSK (agency_id "0") and anyone else (incl. Trezka which has no online
  // booking) fall back to the ZSSK portal.
  return {
    provider: "ZSSK",
    url: `https://ik.zssk.sk/?${qs}`,
  };
}
