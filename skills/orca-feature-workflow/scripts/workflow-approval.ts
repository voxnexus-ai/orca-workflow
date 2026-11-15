import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

// Closed-loop approval: everything runs in the container, so no key or signer is
// involved. The coordinator judges what the user meant, in conversation or email; this module
// checks only the facts around that judgment (who replied, where, for which versions).
export const DECISIONS: Record<string, string[]> = {
  implementation_approval: ["approved", "changes_requested", "rejected"],
  merge_approval: ["workflow_merge_approved", "manual_merge", "fix_requested", "changes_requested"],
  change_approval: ["change_develop", "change_rereview", "change_rejected"],
};

// What a change approval covers: the change proposal and the revised Spec and Plan drafts, as they are now.
export function changeSubject(state: any): Record<string, string> {
  const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const proposal = state.artifacts?.change_proposal, request = state.change_request;
  if (!proposal || !request) throw new Error("no change proposal is waiting for approval");
  if (!existsSync(proposal.path) || digest(proposal.path) !== proposal.sha256) throw new Error("change proposal changed since it was recorded");
  for (const path of [request.spec, request.plan]) if (!existsSync(path)) throw new Error(`revised draft missing: ${path}`);
  const subject: Record<string, string> = { change_proposal: proposal.sha256, spec_draft: digest(request.spec), plan_draft: digest(request.plan) };
  // Legacy Runs have no revision and keep their original approval subject. New revisions
  // are explicitly bound even when all artifact bytes happen to match an older proposal.
  if (Number(request.revision ?? 1) >= 2) subject.revision = String(request.revision);
  if (subject.spec_draft !== request.spec_sha256 || subject.plan_draft !== request.plan_sha256) throw new Error("revised Spec or Plan draft changed after the change proposal was written");
  return subject;
}

export type ApprovalEvidence = {
  decision: string; actor: string; channel: "email" | "conversation" | "initiator";
  message_id?: string; thread_id?: string; source_text: string; source_time: string;
  initiator_session?: string; user_authorization_text?: string;
};

// Who started the Run decides its gates: the user (absent: every earlier Run) or a session the user authorized,
// recorded at start. The user's own words, in conversation or email, always count too.
export type Initiator = { kind: "session"; session: string; name: string; authorization_text?: string; recorded_at: string };

// The initiator's words count only from the session recorded at start; any other session is refused.
export function initiatorOf(state: { initiator?: Initiator }, session: string | undefined): Initiator {
  const initiator = state.initiator;
  if (initiator?.kind !== "session") throw new Error("this Run was started by the user: record the user's own words (--channel conversation or email)");
  if (!session?.trim() || session.trim() !== initiator.session) throw new Error(`initiator words must come from the session recorded at start (${initiator.name}, ${initiator.session}); --initiator-session ${session ?? "(missing)"} does not match`);
  return initiator;
}

// The fields kept with each confirmation the initiator gave: which session, and the user's authorization if any.
export const initiatorFields = (initiator: Initiator, authorization?: string) => ({ initiator_session: initiator.session,
  ...(authorization?.trim() || initiator.authorization_text ? { user_authorization_text: authorization?.trim() || initiator.authorization_text } : {}) });

// Approval, question and clarification mails go to the user only when the user started the Run; alerts still go.
export const asksUserByMail = (state: { initiator?: Initiator }) => state.initiator?.kind !== "session";

// Accepts `Name <user@example.com>` or a bare address.
export const mailAddress = (value: unknown) => (String(value ?? "").match(/<([^<>]+)>\s*$/)?.[1] ?? String(value ?? "")).trim().toLowerCase();

// Re-checks a recorded Gmail reply against the approval request it answers.
export function emailApproval(request: any, stage: string, subject: Record<string, string>, decision: string): ApprovalEvidence {
  const reply = request?.reply;
  // A question the coordinator asked while the Run waited for this approval carries the same binding,
  // so a reply that picks an approval option there counts like a reply to the approval mail.
  const question = request?.kind === "coordinator_question" && request.approval_stage === stage;
  if ((request?.kind !== "approval" || request.stage !== stage) && !question || request.status !== "sent") throw new Error("mail request is not a sent approval for this stage");
  if (JSON.stringify(question ? request.approval_subject : request.subject) !== JSON.stringify(subject)) throw new Error("approval email was sent for different artifact versions");
  if (!reply) throw new Error("approval email has no recorded reply");
  if (reply.thread_id !== request.gmail_thread_id || reply.message_id === request.gmail_message_id ||
      !(Date.parse(reply.received_at) > Date.parse(request.claimed_at))) throw new Error("reply must be a newer message in the sent thread");
  if (!mailAddress(reply.from) || mailAddress(reply.from) !== mailAddress(request.to)) throw new Error("reply sender is not the Run's recipient");
  if (!DECISIONS[stage]?.includes(decision)) throw new Error(`decision must be one of ${DECISIONS[stage]?.join("|")}`);
  return { decision, actor: mailAddress(reply.from), channel: "email",
    message_id: reply.message_id, thread_id: reply.thread_id, source_text: reply.body, source_time: reply.received_at };
}
