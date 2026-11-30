export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  return new Response(
    `<!doctype html>
<html>
<head><title>Client Onboarding Portal (POC 5)</title></head>
<body style="font-family: system-ui, sans-serif; padding: 2rem; max-width: 600px; margin: 0 auto; line-height: 1.6;">
  <h1>Client Onboarding Portal (POC 5)</h1>
  <p>This module runs in <strong>fragments</strong> mode. Its interface is served directly inside Steward's Apps panel and client-share pages.</p>
  <ul>
    <li>Health endpoint: <code>/steward/health</code></li>
    <li>Events webhook: <code>/steward/events</code></li>
    <li>Pages endpoint: <code>/steward/pages/</code></li>
  </ul>
</body>
</html>`,
    {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    },
  );
}
