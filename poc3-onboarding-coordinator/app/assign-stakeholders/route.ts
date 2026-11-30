import { handlers } from "@/lib/module";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handlers().assignStakeholders(request);
}
