import { expect, test } from "bun:test";
import { emailApproval, mailAddress } from "../scripts/workflow-approval";

const prUrl = "https://github.com/example/repo/pull/10";

test("mail addresses compare by address only", () => {
  expect(mailAddress("Owner <Owner@Example.com>")).toBe("owner@example.com");
  expect(mailAddress(" owner@example.com ")).toBe("owner@example.com");
});

test("email approval accepts only the recipient's newer reply in the sent thread for the same versions", () => {
  const subject = { pr: "sha-pr", pr_url: prUrl, head_commit: "abc1234" };
  const request = { kind: "approval", status: "sent", stage: "merge_approval", to: "owner@example.com", subject,
    gmail_message_id: "sent-1", gmail_thread_id: "thread-1", claimed_at: "2026-09-29T07:50:00.000Z", sent_at: "2026-09-29T08:00:00.000Z",
    reply: { message_id: "reply-1", thread_id: "thread-1", received_at: "2026-09-29T07:55:00.000Z", from: "Owner <owner@example.com>",
      body: "可以，合吧" } };
  expect(emailApproval(request, "merge_approval", subject, "workflow_merge_approved")).toMatchObject({ decision: "workflow_merge_approved", actor: "owner@example.com", channel: "email", message_id: "reply-1" });
  const variant = (reply: object) => ({ ...request, reply: { ...request.reply, ...reply } });
  expect(() => emailApproval(variant({ from: "someone@else.com" }), "merge_approval", subject, "workflow_merge_approved")).toThrow("sender");
  expect(() => emailApproval(variant({ thread_id: "other" }), "merge_approval", subject, "workflow_merge_approved")).toThrow("newer message");
  expect(() => emailApproval(variant({ received_at: "2026-09-29T07:49:00.000Z" }), "merge_approval", subject, "workflow_merge_approved")).toThrow("newer message");
  // The coordinator's reading must be one of this stage's options.
  expect(() => emailApproval(request, "merge_approval", subject, "")).toThrow("decision must be one of");
  expect(() => emailApproval(request, "merge_approval", subject, "approved")).toThrow("decision must be one of");
  expect(() => emailApproval(request, "merge_approval", { ...subject, head_commit: "def5678" }, "workflow_merge_approved")).toThrow("different artifact versions");
  expect(() => emailApproval(request, "implementation_approval", subject, "workflow_merge_approved")).toThrow("this stage");
});
