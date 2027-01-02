const maxJobLogBytes = 2 * 1024 * 1024;

// The job logs endpoint returns plain text, unlike the workflow run archive endpoint.
export async function readJobLog(
  repository: string,
  jobId: number,
  token: string
): Promise<string> {
  try {
    const response = await fetch(
      `https://api.github.com/repos/${repository}/actions/jobs/${jobId}/logs`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15_000),
      }
    );
    if (!response.ok) return "";
    const announcedBytes = Number(response.headers.get("content-length"));
    if (Number.isFinite(announcedBytes) && announcedBytes > maxJobLogBytes) return "";
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const reader = response.body?.getReader();
    if (!reader) return "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxJobLogBytes) {
        await reader.cancel();
        return "";
      }
      chunks.push(Buffer.from(value));
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, totalBytes));
  } catch {
    // A missing log must never turn into a guessed root cause or a retry recommendation.
    return "";
  }
}
