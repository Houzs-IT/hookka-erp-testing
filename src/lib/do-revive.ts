// The words of "Revive as Draft", shared by the delivery list, the delivery
// order page and the phone, so the three always say the same thing.
export const REVIVE_DO_LABEL = "Revive as Draft";

export const reviveDoTitle = (doNo: string): string => `Revive ${doNo} as a draft?`;

export const REVIVE_DO_MESSAGE =
  "The cancelled delivery order becomes a draft again under the same number, and its lines claim their production orders back. If another delivery order took any of those production orders meanwhile, the revive is refused and names it.";

export const reviveDoDone = (doNo: string): string =>
  `${doNo} is a draft again — its production orders are claimed back`;
