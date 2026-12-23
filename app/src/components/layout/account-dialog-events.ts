export type AccountDialog = "profile" | "pair-phone" | "brand";
export const ACCOUNT_DIALOG_OPEN_EVENT = "chisabot-account-dialog";

export function openAccountDialog(dialog: AccountDialog) {
  window.dispatchEvent(
    new CustomEvent<AccountDialog>(ACCOUNT_DIALOG_OPEN_EVENT, {
      detail: dialog,
    }),
  );
}
