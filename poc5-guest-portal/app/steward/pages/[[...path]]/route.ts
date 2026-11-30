import { handlers } from "../../../../lib/module";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return handlers().pages(req);
}
