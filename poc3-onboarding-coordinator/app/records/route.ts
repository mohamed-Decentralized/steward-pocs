import { handlers } from "@/lib/module";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handlers().recordsView(request);
}

export async function POST(request: Request): Promise<Response> {
  return handlers().recordsAction(request);
}
