import { handlers } from "@/lib/module";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handlers().complianceDocView(request);
}
