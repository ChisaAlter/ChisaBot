import { useState } from "react";
import { lazyDialog } from "@/components/ui/lazy-dialog";
import { useWindowEvent } from "@/hooks";
import {
  ACCOUNT_DIALOG_OPEN_EVENT,
  type AccountDialog,
  openAccountDialog,
} from "./account-dialog-events";

export type { AccountDialog };
export { openAccountDialog };

const ProfileDialog = lazyDialog(() =>
  import("./profile-dialog").then((m) => m.ProfileDialog),
);
const PairPhoneDialog = lazyDialog(() =>
  import("@/components/devices/pair-phone").then((m) => m.PairPhoneDialog),
);
const BrandDialog = lazyDialog(() =>
  import("./brand-mark").then((m) => m.BrandDialog),
);

export function preloadAccountDialog(dialog: AccountDialog) {
  if (dialog === "profile") ProfileDialog.preload();
  else if (dialog === "pair-phone") PairPhoneDialog.preload();
  else BrandDialog.preload();
}

/** Owned by the signed-in route, not by the desktop/mobile copies of each trigger. */
export function AccountDialogsHost() {
  const [active, setActive] = useState<AccountDialog | null>(null);
  useWindowEvent(ACCOUNT_DIALOG_OPEN_EVENT, (event) => {
    setActive((event as CustomEvent<AccountDialog>).detail);
  });
  const close = (open: boolean) => {
    if (!open) setActive(null);
  };
  return (
    <>
      <ProfileDialog open={active === "profile"} onOpenChange={close} />
      <PairPhoneDialog open={active === "pair-phone"} onOpenChange={close} />
      <BrandDialog open={active === "brand"} onOpenChange={close} />
    </>
  );
}
