/** Every answer about one message names its `id` and, in `receipt`, what happened. */
type InboxMessageAnswer =
  | {
      /** Not final. `ahead` is how many messages are before it in seatd's queue for the seat. */
      readonly id: string;
      readonly receipt: "accepted";
      readonly ahead: number;
      readonly from: string;
      readonly durable?: true | undefined;
    }
  | {
      /** Not final. `since` is ISO-8601 UTC: when this reason began. Written when a hold starts and at once when its reason changes. */
      readonly id: string;
      readonly receipt: "held";
      readonly reason: string;
      readonly since: string;
      readonly detail?: string | undefined;
    }
  | {
      /**
       * Not final. Written once, just before seatd types the first piece, and replayed by `status` and `pending`. A
       * caller that saw it knows the message may have been submitted. A caller that did not see it knows nothing: the
       * answer can still be in the socket's unsent buffer when the connection or the daemon is lost, so after a lost
       * connection a `status` that answers `unknown-id` does not prove the message never went, and resending is not
       * known to be safe.
       */
      readonly id: string;
      readonly receipt: "entering";
    }
  | {
      /**
       * Not the last answer a follower reads: it confirms the entry, and `settled` ends the watch that follows it.
       * `entered` says the seat took the text from its box, not that the message ran; `seatWasIdle` says whether the
       * seat was idle when it did, and so whether the message was taken into the running turn or runs right after it.
       */
      readonly id: string;
      readonly receipt: "entered";
      readonly seatWasIdle?: boolean | undefined;
    }
  | {
      /**
       * Final. After `entered`, seatd watches for the text coming back into the box until it next sees the seat idle
       * with an empty box, and that closes the watch: `settled`. It does not prove the message ran, only that nothing
       * returned it in the window seatd watches.
       */
      readonly id: string;
      readonly receipt: "settled";
    }
  | {
      /**
       * Final. The watch ran past its bound and no look after the enter saw the box clear again: the words were seen
       * enter the box, so the submission is known and only the run is unconfirmed — the message may still have run,
       * for the box may never have shown empty again (a program that folds, keeps the words, or opens a screen).
       * Written once, to everyone following; it never replaces an `entered` a caller already read.
       */
      readonly id: string;
      readonly receipt: "unconfirmed";
      readonly reason: string;
      readonly detail?: string | undefined;
    }
  | {
      /**
       * Final. seatd can no longer tell whether the message was submitted: the seat was lost, or its profile removed,
       * while the entry was in progress, or the screen after Enter showed nothing seatd can read. `reason` names which,
       * as an open string. A client must not label the message not sent or resend it on its own; `refused` stays for a
       * message known not to have gone.
       */
      readonly id: string;
      readonly receipt: "uncertain";
      readonly reason: string;
      readonly detail?: string | undefined;
    }
  | {
      /** `returned` is not final: the message stays pending. `handled-at-desk` is final. */
      readonly id: string;
      readonly receipt: "returned" | "handled-at-desk";
    }
  | {
      /**
       * Final. Taken back. `left` says where its words are, never to be read from `detail`: `none`, they never reached
       * the session; `box`, they sit in its input box, unsent; `dropped`, the session took them into its queue and let
       * them go unrun (a pipe seat's cancel, or a Stop at the desk).
       */
      readonly id: string;
      readonly receipt: "cancelled";
      readonly left: "none" | "box" | "dropped";
      readonly detail?: string | undefined;
    }
  | {
      /** `id` is absent for a line that was not a message line, or whose id could not be read. */
      readonly id?: string | undefined;
      readonly durable?: true | undefined;
      readonly receipt: "refused";
      readonly reason: string;
      readonly detail?: string | undefined;
    };

interface InboxHelloAnswer {
  readonly hello: true;
  readonly receipt: "done";
  readonly rev: number;
  readonly durable: true;
  readonly keepsMs: number;
}

/** An action is keyed by its own name: a refused cancel is no refused message. */
type InboxActionAnswer =
  | { readonly cancel: string; readonly receipt: "done" }
  | { readonly now: string; readonly receipt: "done"; readonly delivery?: "queued" }
  | { readonly now: string; readonly receipt: "queued" }
  | { readonly stop: true; readonly receipt: "done" }
  /** The program answered that it stopped the task, or that it runs no such task. Its own output tells of the end. */
  | { readonly stopTask: string; readonly receipt: "done" }
  | { readonly pending: true; readonly receipt: "done"; readonly count: number }
  | {
      readonly cancel: string;
      readonly receipt: "refused";
      readonly reason: string;
      readonly detail?: string | undefined;
    }
  | {
      readonly now: string;
      readonly receipt: "refused";
      readonly reason: string;
      readonly detail?: string | undefined;
    }
  | {
      readonly stop: true;
      readonly receipt: "refused";
      readonly reason: string;
      readonly detail?: string | undefined;
    }
  | {
      readonly stopTask: string;
      readonly receipt: "refused";
      readonly reason: string;
      readonly detail?: string | undefined;
    }
  | {
      readonly pending: true;
      readonly receipt: "refused";
      readonly reason: string;
      readonly detail?: string | undefined;
    };

/** One answer, to a message, an action or a line. */
type InboxAnswer = InboxMessageAnswer | InboxActionAnswer | InboxHelloAnswer;

export type { InboxActionAnswer, InboxAnswer, InboxMessageAnswer };
