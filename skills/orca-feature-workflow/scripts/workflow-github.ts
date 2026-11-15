// Only a failed read with a concrete transport/server failure may be retried by the receiver.
// Authentication, missing resources, malformed artifacts, and uncertain writes keep their own failure paths.
export class GitHubReadUnavailable extends Error {}

export function githubReadFailure(operation: string, detail: string, code?: string): Error {
  const rateLimited = /HTTP 429\b|\brate limit\b/i.test(detail);
  const permanent = /HTTP (?:401|403|404|422)|unauthorized|forbidden|authentication|permission|not found|could not resolve to a pullrequest|no pull requests? found/i.test(detail);
  const transient = code === "ETIMEDOUT" || /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND)\b|i\/o timeout|error connecting to api\.github\.com|TLS handshake timeout|context deadline exceeded|connection (?:reset|refused)|network is unreachable|temporary failure in name resolution|could not resolve host|HTTP 5\d\d\b/i.test(detail);
  const message = `${operation} failed: ${detail}`;
  return rateLimited || !permanent && transient ? new GitHubReadUnavailable(message) : new Error(message);
}
