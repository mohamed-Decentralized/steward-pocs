import { handlers } from "@/lib/module";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request): Promise<Response> { return handlers().steward.operations(request); }
