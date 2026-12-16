import { IconArrowUpRight } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ConnectionFields } from "@/components/plugins/connection-fields";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { useExternalConnection } from "@/hooks";
import {
  type BrokerField,
  brokeredConnectionFieldsMutationOptions,
  confirmBrokeredConnectionMutationOptions,
  connectAccountMutationOptions,
  connectBrokeredWithFieldsMutationOptions,
  disconnectBrokeredMutationOptions,
  recheckBrokeredConnectionMutationOptions,
} from "@/lib/plugins/mutations";
import { formatUserError } from "@/lib/user-error";

/**
 * One person's own brokered account, on whichever screen is asking.
 *
 * Two screens draw this — the connector's admin page, where an administrator checks the setup they
 * have just finished, and that person's own connected-accounts page — and they drew it twice, forty
 * lines apiece, comment for comment. The cost was not the duplication: it was that both copies held
 * the same two defects, a disconnect that went on reading "Connected" and a deployment with no
 * Composio key that said nothing about it, and both had to be found twice to be fixed once.
 *
 * What genuinely differs between the two stays an argument. An administrator is told their setup is
 * complete without this row; a person is told which Bots can read them as them. The consent flow
 * returns to whichever screen started it. Everything else — what the row says while there is no
 * key, what the dot means, what disconnecting ends — is one answer and lives here.
 */

/**
 * What this person actually does to connect: click through a consent screen, type a secret, or
 * nothing at all.
 *
 * A coarser question than the scheme the app's authorization config was created as. The recorded
 * `authScheme` is a vendor literal — `OAUTH2`, `DCR_OAUTH`, `API_KEY`, `NO_AUTH` and the rest — and
 * a row that branched on it would be re-asking the same three-way question at every branch, each
 * copy free to forget a literal the others remembered.
 */
export type BrokeredAccountKind = "consent" | "fields" | "no-auth";

/** The schemes whose secret a person types, which is the whole of what `fields` means here. */
const FIELD_SCHEMES = ["API_KEY", "BASIC", "BEARER_TOKEN", "BASIC_WITH_JWT"];

/**
 * Which of the three a recorded scheme is.
 *
 * Everything that is not `NO_AUTH` and not one of the typed schemes is consent, including a scheme
 * this file has never heard of: the catalogue is the vendor's and it may name a new one tomorrow,
 * and sending somebody to a consent screen that turns out not to exist is a refusal they can read,
 * where an empty form is a box they cannot fill in.
 */
function kindOf(authScheme: string | null): BrokeredAccountKind {
  if (authScheme === "NO_AUTH") return "no-auth";
  return authScheme !== null && FIELD_SCHEMES.includes(authScheme)
    ? "fields"
    : "consent";
}

/** The row's state and the things it can do, from {@link useBrokeredAccount}. */
export type BrokeredAccount = {
  /** Whether this person's account is live, as the vendor last answered. */
  connected: boolean;
  /**
   * Whether this deployment holds a verdict that the account works, which is a different fact for
   * each kind and is NOT "a real call was made with this key".
   *
   * A different fact from `connected`, and the reason both are here. Composio does not check a
   * submitted key: a connection created with an obviously wrong value comes back ACTIVE and stays
   * ACTIVE, so `connected` for a key app is only that the vendor accepted the row.
   *
   * ON A CONSENT APP THERE IS NO PROBE BEHIND THIS. The confirm writes it true off the vendor's own
   * answer that the account is attached — a consent screen somebody completed is the check — and
   * migration 0038 backfilled every consent row that came before. So nothing here may read `true`
   * as evidence that a call was spent, nor offer an act that needs one.
   *
   * AND `false` IS A PLACEHOLDER AS MUCH AS A VERDICT. The store writes it unconditionally on every
   * key connection, whether or not the app publishes anything to check a key against, so nothing
   * here may explain the `false` off this field. Three states share this one word — nothing to try,
   * tried and passed, tried and refused — and {@link BrokeredAccount.probe} is what tells them
   * apart. Read the two together or not at all.
   */
  verified: boolean;
  /**
   * When that call was made, as the recorded instant. Null where none ever has been.
   *
   * Carried beside `verified` rather than derived from it, because a verification is a past tense
   * and a screen that says so has to say when: "verified" on its own reads as a present-tense fact
   * about a key that may have been revoked at the vendor an hour ago.
   */
  verifiedAt: string | null;
  /**
   * The action that check was spent on, as the last answer named it.
   *
   * THE THREE STATES BEHIND `verified` ARE THIS FIELD'S DOING, and the sentences below are written
   * off it rather than off the flag:
   *
   *   `null`      — nothing was tried: at the time of the check this app published nothing safe to
   *                 spend a key on. A fact about the app and not about the key, and about the app
   *                 THEN — whether it has anything to spend one on now is `checkable`'s question.
   *   a name, verified — the action ran in this person's account and the vendor took the key.
   *   a name, NOT verified — it ran and the app answered with a failure, and the account it ran in
   *                 is still there: a connect leaves it standing deliberately, a re-check because it
   *                 never withdraws one. The row exists, the check did not come back clean, and
   *                 something of theirs is standing at Composio. This is the state an operator has
   *                 to act on — and it is NOT a verdict about the key, because the envelope it is
   *                 read out of carries no status and no error code. See `BrokeredProbe`.
   *   `undefined` — NOT A FOURTH VERDICT BUT THE ABSENCE OF ONE. Nothing has said anything about a
   *                 probe for this row: a held connection, whose rows carry none of this, or an app
   *                 nobody has connected. Nothing may read it as either of the two the server sends.
   *
   * CARRIED BY THE READ AS WELL AS BY THE ANSWERS, which is what keeps the three states apart after
   * a reload. A re-check and a key handed over both come back naming the action, and while this
   * came only from an answer a refresh collapsed the third state into the first and told the one
   * person whose check had failed that nothing had been tried. The connections read carries it now — as
   * the RECORD of what the last check spent, written down by the check itself and read back off the
   * row — and the freshest answer still wins over it, because an answer is a newer record of the
   * same thing.
   *
   * A PAST TENSE, WHICH IS THE WHOLE OF WHAT IT IS FOR. This is what the sentence is drawn from and
   * it is never what the Re-check button is gated on: what the check spent and what there is to
   * spend now are two questions, and {@link BrokeredAccount.checkable} is the second one. Asking
   * this field the second question is what deadlocked the button — see that field.
   */
  probe: string | null | undefined;
  /**
   * Whether the app has anything to check this key against today.
   *
   * THE BUTTON'S OWN QUESTION, AND NOT THE SENTENCE'S. It is asked of the APP — has it published an
   * action safe to spend a key on — where {@link BrokeredAccount.probe} is asked of the connection,
   * and answers what the last check actually spent. The two agreed while the probe was derived on
   * every read, and they part company exactly when they should: an app that publishes something now
   * and published nothing then.
   *
   * WITHOUT IT THE ROW DEADLOCKS. A key accepted against an app with nothing to try records no
   * action, permanently and correctly; a button gated on that record is withheld permanently too,
   * even once the app publishes something — and pressing that button is the only thing that could
   * ever write an action into the record. The one act that would end the state is the act being
   * withheld.
   *
   * FALSE WHERE NOTHING HAS SAID, which is not the hedge `probe` needs. There is no sentence to get
   * wrong here, only a button to offer or withhold, and withholding is the direction that cannot
   * mislead: a press with nothing to spend could only ask for the same answer again.
   */
  checkable: boolean;
  /**
   * Whether this deployment has a Composio key at all.
   *
   * Carried through the hook rather than passed to the row separately, so a caller wires the row up
   * once: with no key there is no broker to ask, nothing to confirm on arrival, and neither action
   * below can do anything but fail.
   */
  configured: boolean;
  /** See {@link BrokeredAccountKind}. Derived here so no branch below re-asks. */
  kind: BrokeredAccountKind;
  /** Leave for the vendor's consent screen. */
  connect: () => void;
  /** End the account at Composio, not only here. */
  disconnect: () => void;
  connecting: boolean;
  disconnecting: boolean;
  /**
   * Whether a disconnect from this screen landed, as opposed to an account that was never made.
   *
   * Both read as not connected and they are not the same sentence. For an app whose secret somebody
   * typed, what disconnecting did NOT do is the part worth saying — the key is still live at the
   * vendor — and there is nobody to say it to until they have actually pressed the button.
   */
  disconnected: boolean;
  /**
   * What the app wants typed in, as it last answered. Null until it has answered anything, and for
   * every app nobody types anything into.
   *
   * THE LAST ANSWER RATHER THAN THE PENDING REQUEST'S, which is what lets a reopened dialog draw a
   * form at all. Asking again is a fresh mutation and a mutation clears its own `data` as it fires,
   * so reading the request would make this null on every open — see the hook for what that cost.
   */
  fields: BrokerField[] | null;
  /** Ask the app what it needs, which is the first press on a `fields` app. */
  requestFields: () => void;
  /**
   * Why the app could not be asked what it needs, or null.
   *
   * THE TWIN OF {@link submissionError}, ON THE PRESS BEFORE IT AND FOR ITS EXACT REASON. This press
   * is what OPENS the modal, so its refusal always lands with the dialog already up and the screen's
   * banner already behind the backdrop — the one arrangement in which a sentence reported to the
   * screen reaches nobody at all.
   *
   * AND THERE IS NO GENERIC LINE THAT COULD STAND IN FOR IT. The route refuses this press four ways
   * and the four name four different remedies: an app that needs no account, so there is nothing to
   * connect and nothing is wrong; an account this person already holds, which has to be disconnected
   * before another can be made; a directory Composio would not answer with; and a deployment with no
   * broker key at all, which is an administrator's to set. A dialog saying "that app could not be
   * asked what it needs" is true of all four and useful about none.
   */
  fieldsError: string | null;
  /**
   * Finish the connection with what the person typed.
   *
   * The values are handed straight to the request and held nowhere else: they are somebody's own
   * key, and this hook keeps no copy a later render could read back.
   */
  submitFields: (values: Record<string, string>) => void;
  requestingFields: boolean;
  submittingFields: boolean;
  /**
   * Why the last attempt to hand over what somebody typed was refused, or null.
   *
   * Carried out of the hook as well as reported to the screen's banner, because the form is a
   * modal. The banner is behind its backdrop, so Composio's own sentence — the one this path spends
   * a dropped `cause` to preserve — arrived where the person could not read it, over a form still
   * holding the key it was about.
   */
  submissionError: string | null;
  /** Spend one read-only call at the vendor to find out whether the key still works. */
  recheck: () => void;
  rechecking: boolean;
};

export function useBrokeredAccount(input: {
  serverId: string;
  /** Whether this row is about a brokered app at all. Asked of the recorded row by the caller. */
  brokered: boolean;
  /** See {@link BrokeredAccount.configured}. */
  configured: boolean;
  /** What this deployment recorded, which is what stands until the vendor has answered anything. */
  recorded: boolean;
  /** See {@link BrokeredAccount.verified}, as this deployment last wrote it down. */
  verified: boolean;
  /** See {@link BrokeredAccount.verifiedAt}, as this deployment last wrote it down. */
  verifiedAt: string | null;
  /**
   * Which action the last check of this key SPENT, as the connections read has it recorded.
   *
   * The read's record and not an answer to anything pressed here, which is exactly what makes it
   * worth passing: it is all the row has on a page that has only loaded. Undefined where the
   * recorded row carries no such field — a held connection, or an app nobody has connected — and
   * null where the check spent nothing. See {@link BrokeredAccount.probe} for what each of those
   * means to the sentence the row draws.
   */
  probe: string | null | undefined;
  /**
   * Whether the app has anything to check this key against today, as the connections read answers.
   *
   * THE ONLY PLACE THIS CAN COME FROM. It is a fact about what the app publishes NOW, so the read
   * is what knows it, and — unlike the record above — no answer to anything pressed here improves
   * on it. See {@link BrokeredAccount.checkable}, and the return below for why no answer overrides
   * it. Flattened to false by the caller where the row carries nothing, because a missing gate and
   * a closed gate are the same gate.
   */
  checkable: boolean;
  /**
   * How the app's authorization config was CREATED, as the vendor's own scheme literal.
   *
   * Read off the recorded server row rather than off a connection row: the connections endpoint
   * answers two different row shapes, so the absence of a field there says which READ a row came
   * from and never how an app connects. Null where the app is not brokered at all.
   */
  authScheme: string | null;
  /** Which screen the vendor's callback puts somebody down on. */
  returnTo: "settings" | "admin";
  /**
   * Where this row's failures go: the screen's own banner.
   *
   * Called with null as an action starts, so the reason the last attempt failed is not left sitting
   * over the one now in flight.
   */
  report: (message: string | null) => void;
}): BrokeredAccount {
  const queryClient = useQueryClient();
  const {
    authScheme,
    brokered,
    checkable,
    configured,
    recorded,
    probe,
    report,
    returnTo,
    serverId,
    verified,
    verifiedAt,
  } = input;

  /*
   * Ask the vendor whether this person's brokered account is actually live, on arrival.
   *
   * The return trip from consent is an ordinary redirect with nothing signed in it, so being back
   * on the page proves nothing about what happened at the vendor. The row a screen would otherwise
   * read is written from that same unproven return, which is why the answer is asked for rather
   * than assumed.
   *
   * Deliberately not wired into the banner. Somebody who abandoned the consent screen — or who has
   * simply never connected — arrives with nothing at the vendor to confirm, and that is an ordinary
   * state of the page, not a failure of it. It reads as not connected, which is what it is; a red
   * sentence across the top would be the page reporting its own question as somebody's problem.
   *
   * Not asked at all where there is no key. The endpoint answers 503, the screen swallows it, and
   * the row falls back to whatever we recorded — so the question can only ever be a wasted request
   * that ends in the one state this row has a sentence for anyway.
   */
  const currentServerIdRef = useRef(serverId);
  currentServerIdRef.current = serverId;

  const confirmation = useMutation(
    confirmBrokeredConnectionMutationOptions(queryClient),
  );
  const confirmAccount = confirmation.mutate;
  const forgetConfirmation = confirmation.reset;

  const recheck = useMutation({
    ...recheckBrokeredConnectionMutationOptions(queryClient),
    onError: (thrown: Error, targetServerId: string) => {
      if (currentServerIdRef.current !== targetServerId) return;
      report(formatUserError(thrown, "检查账号连接状态失败，请稍后重试。"));
    },
  });
  const forgetRecheck = recheck.reset;

  const submission = useMutation({
    ...connectBrokeredWithFieldsMutationOptions(queryClient),
    onError: (thrown: Error, variables) => {
      if (currentServerIdRef.current !== variables.serverId) return;
      report(formatUserError(thrown, "保存账号连接失败，请稍后重试。"));
      forgetConfirmation();
      forgetRecheck();
    },
    onSuccess: (_data, variables) => {
      if (currentServerIdRef.current !== variables.serverId) return;
      forgetConfirmation();
      forgetRecheck();
    },
  });
  const forgetSubmission = submission.reset;

  const forgetAnswers = () => {
    forgetConfirmation();
    forgetRecheck();
    forgetSubmission();
  };

  const connect = useMutation({
    ...connectAccountMutationOptions(returnTo),
    onError: (thrown: Error, targetServerId: string) => {
      if (currentServerIdRef.current !== targetServerId) return;
      report(formatUserError(thrown, "发起账号连接失败，请稍后重试。"));
    },
    onSuccess: (authorizationUrl, targetServerId) => {
      if (currentServerIdRef.current !== targetServerId) return;
      forgetAnswers();
      if (authorizationUrl === null) {
        report(
          "这个应用是靠你手里的密钥连上的，不走对方的授权页，所以没有可以送你过去的页面，这次也什么都没连上。刷新这个页面，再按一次「连接」。",
        );
        return;
      }
      window.location.href = authorizationUrl;
    },
  });

  const disconnect = useMutation({
    ...disconnectBrokeredMutationOptions(queryClient),
    onError: (thrown: Error, targetServerId: string) => {
      if (currentServerIdRef.current !== targetServerId) return;
      report(formatUserError(thrown, "断开账号连接失败，请稍后重试。"));
      forgetAnswers();
    },
    onSuccess: (_data, targetServerId) => {
      if (currentServerIdRef.current !== targetServerId) return;
      forgetAnswers();
    },
  });

  const fieldsRequest = useMutation({
    ...brokeredConnectionFieldsMutationOptions(),
    onError: (thrown: Error, targetServerId: string) => {
      if (currentServerIdRef.current !== targetServerId) return;
      report(formatUserError(thrown, "读取连接配置项失败，请稍后重试。"));
    },
  });

  const [prevServerId, setPrevServerId] = useState(serverId);
  const [published, setPublished] = useState<BrokerField[] | null>(null);
  if (prevServerId !== serverId) {
    setPrevServerId(serverId);
    setPublished(null);
  } else if (
    fieldsRequest.isSuccess &&
    fieldsRequest.variables === serverId &&
    fieldsRequest.data !== published
  ) {
    setPublished(fieldsRequest.data);
  }

  const lastServerIdRef = useRef(serverId);
  useExternalConnection(`reset:${serverId}`, () => {
    if (lastServerIdRef.current === serverId) return;
    lastServerIdRef.current = serverId;
    confirmation.reset();
    recheck.reset();
    connect.reset();
    disconnect.reset();
    fieldsRequest.reset();
    submission.reset();
    setPublished(null);
  });

  useExternalConnection(
    brokered && configured ? `confirm:${serverId}` : false,
    () => {
      confirmAccount(serverId);
    },
  );

  const activeConfirmation =
    confirmation.variables === serverId ? confirmation.data : undefined;
  const activeRecheck =
    recheck.variables === serverId ? recheck.data : undefined;
  const activeSubmissionData =
    submission.variables?.serverId === serverId ? submission.data : undefined;

  const answered =
    activeRecheck && activeRecheck.probe !== null
      ? activeRecheck
      : activeSubmissionData;

  return {
    connected: activeConfirmation?.connected ?? recorded,
    verified: activeRecheck ? activeRecheck.verified : verified,
    verifiedAt: activeRecheck ? activeRecheck.verifiedAt : verifiedAt,
    probe: answered ? answered.probe : probe,
    checkable,
    recheck: () => {
      report(null);
      forgetSubmission();
      recheck.mutate(serverId);
    },
    rechecking: recheck.isPending && recheck.variables === serverId,
    configured,
    connect: () => {
      report(null);
      connect.mutate(serverId);
    },
    connecting: connect.isPending && connect.variables === serverId,
    disconnect: () => {
      report(null);
      disconnect.mutate(serverId);
    },
    disconnecting: disconnect.isPending && disconnect.variables === serverId,
    disconnected: disconnect.isSuccess && disconnect.variables === serverId,
    kind: kindOf(authScheme),
    fields: prevServerId === serverId ? published : null,
    requestFields: () => {
      report(null);
      forgetSubmission();
      fieldsRequest.mutate(serverId);
    },
    requestingFields:
      fieldsRequest.isPending && fieldsRequest.variables === serverId,
    fieldsError:
      fieldsRequest.variables === serverId
        ? (fieldsRequest.error?.message ?? null)
        : null,
    submitFields: (values: Record<string, string>) => {
      report(null);
      submission.mutate({ serverId, values });
    },
    submittingFields:
      submission.isPending && submission.variables?.serverId === serverId,
    submissionError:
      submission.variables?.serverId === serverId
        ? (submission.error?.message ?? null)
        : null,
  };
}

/**
 * The day a check was made, in the reader's own locale.
 *
 * A day rather than "2 hours ago": the point of the sentence is that the check is a past tense that
 * keeps receding, and a relative phrase recomputed on every render reads as a fact about now.
 */
function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("zh-CN");
}

/**
 * The line beneath the word, which is where the three kinds actually differ.
 *
 * THEY DO NOT DIFFER IN THE WORD. A consent screen and a key somebody typed both end in a live
 * account, and "Connected" is true of both; a second word for the second kind would invite a
 * distinction there is no fact behind. What differs is what that connection rests on, and how much
 * this deployment can honestly claim to know about it — which is a sentence, not a label.
 *
 * COMPOSIO NEVER RE-CHECKS A SUBMITTED KEY. It answers ACTIVE forever, so a key revoked at the
 * vendor last week still reads as connected here. The verification makes exactly one moment true,
 * so the row names that moment instead of asserting a present tense it does not hold.
 */
function accountSentence(input: {
  account: BrokeredAccount;
  /** The app's own name, as the screen drawing this row knows it. */
  title: string;
  connectedDescription: string;
  disconnectedDescription: string;
  disconnectedReassurance: string | undefined;
}): string {
  const {
    account,
    connectedDescription,
    disconnectedDescription,
    disconnectedReassurance,
    title,
  } = input;

  if (!account.configured) {
    return "当前工作区尚未启用第三方账号连接服务，请联系工作区管理员开启连接器服务。应用仍处于启用状态，现有工具授权仍然保留。";
  }

  if (account.kind === "no-auth") {
    /*
     * Neither screen's own sentence fits: both are about an account, and there is none to have.
     * Capitalised because this is the one position the name opens a sentence in.
     */
    return `${title.charAt(0).toUpperCase()}${title.slice(1)} 无需连接账号。获得这些工具授权的机器人可直接使用。`;
  }

  if (account.kind === "fields") {
    if (account.connected) {
      if (account.verified && account.verifiedAt) {
        return `已使用你提供的密钥连接，最近检查时间：${formatDate(account.verifiedAt)}。`;
      }
      /*
       * A CHECK WAS SPENT AND DID NOT COME BACK CLEAN, and the account it was spent in is still
       * there — the one state where the sentence below was not vague but FALSE. Two facts are this
       * person's to act on and both go in: a check against this app failed, an account of theirs is
       * live at Composio, and the row says which button ends which.
       *
       * AND IT NO LONGER SAYS THE KEY WAS REJECTED, which is the half this line could not support.
       * The verdict behind it is read out of Composio's `{ data, error, successful }` envelope,
       * which carries no status and no error code — so a rate limit on the check, a scope the key
       * legitimately lacks for that one action, and a credential the vendor really did reject all
       * arrive identically. Telling somebody their key is bad on that evidence sends them to fetch
       * and re-enter a key that was very probably fine. See `BrokeredProbe` in the store.
       *
       * WHY THE ACCOUNT STANDS IS NOT ASSERTED EITHER, because two paths reach this state: a
       * connect whose check failed, which now deliberately leaves the account it made rather than
       * destroying a connection on evidence it does not have, and a re-check, which never withdraws
       * one because the account predates the press and is the person's own. The standing account is
       * the actionable half either way.
       *
       * BOTH WAYS OUT ARE NAMED, because neither is obvious from a row that says "Connected": the
       * account ends with the button beside this line, and a check that failed for a passing reason
       * is worth a second press rather than a second connection.
       */
      if (account.probe && !account.verified) {
        return `使用你的密钥验证 ${title} 时未通过，原因可能是密钥，也可能是 ${title} 服务。账号仍保留在 Composio 中。请点击重新检查，或先断开连接，再使用新密钥连接。`;
      }
      /*
       * NOTHING WAS SPENT ON IT, WHICH IS A FACT ABOUT THE CHECK AND ABOUT THE APP AT THE TIME. The
       * record names no action: when the key was taken this app published none safe to spend it on,
       * so the check was not skipped and could not be made. Said plainly because the alternative
       * reading — that this deployment doubts the key — is the one a person supplies for themselves
       * when a row goes quiet.
       *
       * ITS SECOND CLAUSE IS AS OF THE CHECK, NOT AS OF TODAY, AND SAYS SO IN ITS TENSE. The app
       * published nothing safe to try a key on when the key was taken; whether it publishes
       * something now is a question this sentence does not answer, and must not, because a sentence
       * drawn from today's listing is how a key nobody tried came to be accused of being rejected.
       * Where the app HAS since published something the present-tense half reaches the person as
       * the Re-check button beside this line, which `checkable` puts there in exactly that state —
       * so the row offers the act that would make this sentence current rather than asserting a
       * check it has not made. A past tense is what keeps the two from reading as a contradiction:
       * a button to check with, beside a line that never claimed there was nothing to check with
       * today.
       */
      if (account.probe === null) {
        return `已使用你提供的密钥连接。由于 ${title} 当时未提供可安全测试密钥的接口，连接时没有验证密钥。这表示应用未提供验证接口，无法据此判断密钥是否有效。`;
      }
      /*
       * AND NOTHING HAS SAID WHICH, which is no longer the page load: the connections read carries
       * the recorded probe now, so a reload lands on one of the two sentences above. What is left
       * here is a row nothing has told about a probe either way — a held connection, whose rows
       * carry none of this — and all it knows is that the key was taken. Those two sentences are the
       * two things a record can say; this is what stands where there is no record, and it must not
       * borrow either.
       */
      return `已使用你提供的密钥连接，连接时未向 ${title} 验证密钥。`;
    }
    /*
     * WHAT DISCONNECTING DID NOT DO. The account ends at Composio and the key does not end
     * anywhere: it is still valid at the vendor and still works for anyone holding it. Saying
     * "disconnected" and stopping would leave somebody believing they had ended access they still
     * have live, so the row names the step this deployment cannot take for them.
     */
    if (account.disconnected) {
      return `已从 Composio 移除。密钥在 ${title} 中仍然有效；如果需要撤销访问，请前往该服务轮换密钥。`;
    }
    /*
     * NOT THE SCREEN'S OWN SENTENCE, which is written for the kind that leaves: one of the two says
     * connecting takes you to Composio and then to the vendor to consent, and pressing Connect here
     * opens a form and asks for a secret instead. A sentence that promises a trip nobody is about to
     * take is a worse preparation for the dialog than no sentence at all.
     *
     * THE SCREEN'S REASSURANCE IS KEPT THOUGH ITS SENTENCE IS NOT. What an administrator needs to
     * read here — that finishing the connector does not wait on them connecting — is true whichever
     * way this app is connected, and a row that replaced the whole line took it away with the trip
     * it was right to drop.
     */
    const asked = `这个应用是靠你手里的密钥连上的，不会打开 ${title} 的授权页。点「连接」会直接向你要这把密钥。`;
    return disconnectedReassurance
      ? `${asked} ${disconnectedReassurance}`
      : asked;
  }

  /*
   * A consent app keeps the screen's own sentence, prefixed by what the connection rests on. What
   * differs between an administrator checking their setup and a person checking who reads their
   * mail is an argument, not a branch — see this file's opening comment.
   */
  return account.connected
    ? `已通过 ${title} 的授权页连上。${connectedDescription}`
    : disconnectedDescription;
}

/**
 * The row itself, for a `PageRows` card on either screen.
 *
 * The `Item` and, for an app whose secret a person types, the dialog that takes it. Where the row
 * sits in the card, and whether a `Separator` precedes it, is the screen's business and differs
 * between the two; the dialog is portalled to the body and so sits nowhere at all.
 */
export function BrokeredAccountRow({
  account,
  connectedDescription,
  disconnectedDescription,
  disconnectedReassurance,
  title,
}: {
  account: BrokeredAccount;
  /** What being connected means on this screen, said beside the button rather than after it. */
  connectedDescription: string;
  /** What connecting would do, in the voice of whoever is reading. */
  disconnectedDescription: string;
  /**
   * What stays true whether or not this person ever connects, in that same voice.
   *
   * Separate from `disconnectedDescription` because only part of a screen's line survives the kind
   * that does not leave: the half describing the trip to a consent screen is wrong for an app whose
   * key somebody types, and the half telling an administrator their setup is already complete is
   * right for both. A screen with nothing of the second kind to say passes nothing.
   */
  disconnectedReassurance?: string;
  /**
   * The app's own name, for the sentences that name it.
   *
   * Required, because the sentences it appears in are the ones whose whole job is to name a place:
   * where a key still works after a disconnect, whose consent screen a connection rests on, which
   * app needs no account at all. "Your key still works at the app" tells somebody nothing they can
   * act on, so a screen that cannot name the app has no business drawing this row.
   */
  title: string;
}) {
  /*
   * Whether the form is on screen, which is the whole of what this row holds.
   *
   * An app nobody consents to is connected by typing a key rather than by leaving for a consent
   * screen, and the layout's answer to more than one value is a dialog rather than fields wedged
   * into the row. What goes in those fields is asked for when this opens and is held by the form
   * itself — see `connection-fields.tsx` — so closing this forgets it.
   */
  const [asking, setAsking] = useState(false);

  /*
   * A connection that landed takes its own form off the screen.
   *
   * The row behind redraws as connected on the refetch either way; without this the person is left
   * reading the form they just submitted, over a row that says it worked.
   */
  if (account.connected && asking) setAsking(false);

  return (
    <>
      <Item size="sm">
        <ItemContent>
          {/* Not "Connect your account": the row is also the connected state, and a title has to
              read for both. */}
          <ItemTitle>{"您的账号"}</ItemTitle>
          {/* Unclamped where the key is missing: that sentence is the only place the setting is
              named, so it is the point rather than a hint. */}
          <ItemDescription
            className={account.configured ? undefined : "line-clamp-none"}
          >
            {accountSentence({
              account,
              connectedDescription,
              disconnectedDescription,
              disconnectedReassurance,
              title,
            })}
          </ItemDescription>
        </ItemContent>
        {/*
         * AN APP THAT NEEDS NO ACCOUNT HAS NOTHING HERE AT ALL — no Connect, and not a disabled one
         * either. There is no account to make and none to end, so a button would offer an act with
         * no effect and a greyed one would announce a step somebody is missing when they are not.
         * The sentence above already says the app works as it is.
         *
         * Still drawn where the key is missing, because then nothing works, this app included.
         */}
        {account.configured && account.kind === "no-auth" ? null : (
          <ItemActions>
            {!account.configured ? (
              /*
               * A value and nothing to press, which is the layout's read-only row: the deployment
               * has no key, so Connect could only fail at the broker and Disconnect could only fail
               * at it twice. A button that cannot work is worse than no button — it invites the
               * second press that files a record of an act that did not happen.
               */
              <span className="text-muted-foreground text-xs">
                {"密钥缺失"}
              </span>
            ) : account.connected ? (
              <>
                {/* Decorative: the word beside it already says which. */}
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-emerald-500"
                />
                {/* The same word for both kinds. The line beneath says what it rests on. */}
                <span className="text-muted-foreground text-xs">
                  {"已连接"}
                </span>
                {/*
                 * OFFERED ONLY ON A KEY APP, BECAUSE THAT IS THE ONLY KIND A RE-CHECK IS AN ACT ON.
                 * A consent connection is written verified by the confirm, with no probe behind it,
                 * and migration 0038 backfilled every consent row that came before — see
                 * {@link BrokeredAccount.verified} — so a gate that asked only about a check would
                 * draw Re-check on every connected Gmail a deployment already had, where pressing it
                 * could only fail.
                 *
                 * AND THE SECOND HALF ASKS WHETHER THERE IS ANYTHING TO CHECK WITH, WHICH IS NOT
                 * "HAS A CHECK PASSED". Gating on `verified` withheld the button in the one state
                 * somebody reaches for it hardest: a key the vendor has just rejected, which they
                 * have gone and corrected and now want tried again. An app with nothing to spend
                 * the key on is the only state with nothing to press, because the button could only
                 * ask for the same answer again.
                 *
                 * AND IT ASKS `checkable`, NOT `probe`, WHICH IS THE WHOLE OF THE DIFFERENCE. This
                 * is a question about the app TODAY, and `probe` is the record of what the last
                 * check spent — a fact about the past that no later listing can move. The two
                 * agreed while the probe was derived on every read. Once it became a record they
                 * stopped: a key accepted against an app that published nothing records null for
                 * good, so a gate on that record withheld the button for good, even after a Refresh
                 * gave the app something to try — and pressing this button is the only thing in the
                 * product that could ever write an action into that record, so nothing could ever
                 * end the state from inside it. The sentence above still reads the record, because
                 * what to SAY is what happened; what to OFFER is what is possible now.
                 */}
                {account.kind === "fields" && account.checkable ? (
                  <Button
                    disabled={account.rechecking}
                    onClick={account.recheck}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {account.rechecking ? "正在检查…" : "重新检查"}
                  </Button>
                ) : null}
                <Button
                  disabled={account.disconnecting}
                  onClick={account.disconnect}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {"断开连接"}
                </Button>
              </>
            ) : (
              /* The arrow says this leaves ChisaBot for the vendor's consent page. It does. */
              <Button
                disabled={account.connecting}
                onClick={() => {
                  /*
                   * A key app goes nowhere: it opens the form below and asks the app what belongs in
                   * it. The question is asked on every open rather than once, because what an app
                   * publishes is the vendor's and may differ from what it published last time.
                   */
                  if (account.kind === "fields") {
                    setAsking(true);
                    account.requestFields();
                    return;
                  }
                  account.connect();
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                {"连接"}
                <IconArrowUpRight />
              </Button>
            )}
          </ItemActions>
        )}
      </Item>

      <Dialog onOpenChange={setAsking} open={asking}>
        <DialogContent>
          <DialogHeader>
            {/* The title the row above cannot have: this exists only while the account is not
                connected, so it is free to name the act rather than the subject. */}
            <DialogTitle>{"连接您的账号"}</DialogTitle>
          </DialogHeader>
          <DialogBody className="mt-4">
            {/*
             * THE REFUSAL FIRST, AND IT IS FIRST BECAUSE THE LIST OUTLIVES THE PRESS THAT FETCHED IT.
             *
             * THE REFUSAL WHERE THE PERSON IS LOOKING, AND IT IS THE SERVER'S OWN SENTENCE. It
             * reaches the screen's banner too, and that banner is behind this dialog's backdrop —
             * so the four things the route can say here, each naming a different thing to do, all
             * arrived where nobody could read them, and what stood in their place was the waiting
             * line: true of every one of them and actionable about none. "This app needs no
             * account" and "you already have one, disconnect it first" are not "try again".
             *
             * AND IT WOULD BE UNREACHABLE ANYWHERE BELOW THE FORM. `account.fields` is the app's
             * LAST answer rather than this press's, so a second open that Composio refuses still
             * has a list to draw — and a form drawn over a swallowed refusal is worse than a stale
             * one: it invites the one act that cannot work, sending a list the app has just
             * declined to confirm, and the 400 that comes back names a field rather than the
             * outage. A refusal clears it from the screen instead, and the person still has the
             * sentence that says which act ends the state.
             *
             * A FRESH PRESS CLEARS THIS ON ITS OWN, so it cannot outlive its own retry: firing the
             * mutation dispatches `pending`, which sets `error: null`. That is the same fact about
             * mutation state the held list above exists to work around, working the other way.
             */}
            {account.fieldsError ? (
              // `role="alert"` and the destructive colour for the reason the submission refusal
              // has them: this is the server refusing, not the dialog waiting.
              <p className="break-words text-destructive text-sm [overflow-wrap:anywhere]" role="alert">
                {account.fieldsError}
              </p>
            ) : account.fields ? (
              <ConnectionFields
                busy={account.submittingFields}
                fields={account.fields}
                onSubmit={account.submitFields}
              />
            ) : account.requestingFields ? (
              <p className="text-muted-foreground text-sm">
                {"询问应用需要什么……"}
              </p>
            ) : (
              /*
               * AND THE LINE FOR A PRESS THAT ANSWERED NOTHING AT ALL, which is what is left once
               * the sentence above has its own branch: no fields, no request in flight and no
               * refusal — the route answered 200 with no `fields` on it, which is the drift between
               * this screen's copy of the typed-scheme list and the server's, seen from this side.
               * That answer also takes any held list away with it, which is why this is reachable
               * on a second open and not only on a first.
               */
              <p className="text-muted-foreground text-sm">
                {"无法询问该应用其需求。请关闭此窗口并重试。"}
              </p>
            )}
            {/*
             * THE REFUSAL WHERE THE PERSON IS LOOKING. It reaches the screen's banner too, and that
             * banner is behind this dialog's own backdrop: a key Composio would not take said so in
             * the vendor's words, at the top of a page nobody could see, while the form sat open as
             * though nothing had been answered.
             *
             * Under the form rather than over it, beside the button that was just pressed, and the
             * form stays up holding what was typed — a key is corrected, not retyped.
             */}
            {account.submissionError ? (
              <p className="mt-3 break-words text-destructive text-sm [overflow-wrap:anywhere]" role="alert">
                {account.submissionError}
              </p>
            ) : null}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
